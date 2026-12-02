// Vercel serverless function: POST /api/explain
// Explains one dashboard number with AI (Groq). The server recalculates the figures itself
// from the published CSV tables for the current filters, so the AI only ever sees real numbers,
// and the API key (set in Vercel) never reaches the browser.

// Which AI to use: Google Gemini if GEMINI_API_KEY is set (free key at aistudio.google.com),
// otherwise Groq with GROQ_API_KEY. Both use the same OpenAI-style chat format. Keys stay in Vercel.
function provider() {
  if (process.env.GEMINI_API_KEY) return { name: "Google Gemini", key: process.env.GEMINI_API_KEY,
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: process.env.AI_MODEL || "gemini-flash-latest" };
  if (process.env.GROQ_API_KEY) return { name: "Groq", key: process.env.GROQ_API_KEY,
    url: "https://api.groq.com/openai/v1/chat/completions", model: process.env.AI_MODEL || process.env.GROQ_MODEL || "openai/gpt-oss-20b" };
  return null;
}
const SYSTEM =
  "You explain dashboard figures to a business reader. Use only the figures provided and keep their units. " +
  "In up to three sentences, describe what changed and suggest one possible reason, clearly labelled as a hypothesis. " +
  "End with one thing the reader could check.";

function parseCSV(text) {
  text = String(text).replace(/^\uFEFF/, "");
  const rows = []; let row = [], cur = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; } else cur += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(cur); cur = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(cur); rows.push(row); row = []; cur = ""; }
    else cur += ch;
  }
  if (cur !== "" || row.length) { row.push(cur); rows.push(row); }
  const head = (rows.shift() || []).map(h => h.trim());
  return rows.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
}

// Read the dashboard's CSV tables. First straight from the deployed project files (vercel.json
// includes data/** in this function), then over HTTP from this site as a fallback.
const fs = require("fs"), path = require("path");
const NEED = { results: "driver_code", sprint_results: "sprint_points", races: "round", drivers: "driver_name" };
// Call the AI. Retries once on a busy/unavailable answer (429/500/503) and, for Gemini, falls back
// to other Flash models, so one overloaded model doesn't break the dashboard.
async function callAI(P, payload) {
  const models = [P.model].concat(P.name === "Google Gemini" && !process.env.AI_MODEL ? ["gemini-3.6-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"] : []);
  let last = "";
  for (const model of models) {
    for (let attempt = 0; attempt < 2; attempt++) {
      const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 20000);
      const r = await fetch(P.url, { method: "POST", signal: ctrl.signal,
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${P.key}` },
        body: JSON.stringify({ ...payload, model }) }).finally(() => clearTimeout(timer));
      let data = await r.json().catch(() => ({}));
      if (Array.isArray(data)) data = data[0] || {};
      if (r.ok) {
        const text = ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
        if (text) return { text, model };
        last = "The AI returned an empty answer."; break;
      }
      last = `${r.status}${data.error && data.error.message ? ": " + data.error.message : ""}`;
      if (r.status === 401 || r.status === 403 || r.status === 400 && !/model/i.test(last)) throw new Error(`The AI service rejected the request (${last.slice(0, 160)})`);
      if (![429, 500, 502, 503, 504].includes(r.status)) break; // e.g. 404 model not found: try the next model
      await new Promise(ok => setTimeout(ok, 1200));
    }
  }
  throw new Error(`The AI service is unavailable right now (${last.slice(0, 160)}). Try again in a minute.`);
}

async function loadTables(host) {
  const out = {}; let source = "file";
  for (const t of Object.keys(NEED)) {
    let text = null;
    for (const dir of [path.join(process.cwd(), "data"), path.join(__dirname, "..", "data")]) {
      try { text = fs.readFileSync(path.join(dir, t + ".csv"), "utf8"); break; } catch (e) { /* try next */ }
    }
    if (text == null && host) {
      source = "http";
      const r = await fetch(`https://${host}/data/${t}.csv`);
      text = r.ok ? await r.text() : "";
    }
    const rows = parseCSV(text || "");
    if (!rows.length || !(NEED[t] in rows[0])) throw new Error(`Couldn't read the data table ${t}.csv on the server.`);
    out[t] = rows;
  }
  return { ...out, source };
}

// Points per start for one driver: first half (rounds 1–10) = previous value, second half = this value.
function computeFigures({ results, sprints, races, drivers }, driver, cond, team) {
  const sp = {}; sprints.forEach(s => sp[s.round + "|" + s.driver_code] = +s.sprint_points);
  const condOf = {}; races.forEach(r => condOf[+r.round] = r.conditions);
  const nRounds = Math.max(...races.map(r => +r.round));
  const rows = results.filter(r => r.driver_code === driver && (cond === "all" || condOf[+r.round] === cond) && (team === "all" || r.team === team));
  const half = (lo, hi) => {
    const rs = rows.filter(r => +r.round >= lo && +r.round <= hi);
    const pts = rs.reduce((a, r) => a + +r.race_points + (sp[r.round + "|" + r.driver_code] || 0), 0);
    return { starts: rs.length, points: pts, pps: rs.length ? pts / rs.length : null,
      retirements: rs.filter(r => r.status !== "classified").length, wins: rs.filter(r => r.finish_position === "1").length };
  };
  const a = half(1, 10), b = half(11, nRounds);
  const name = (drivers.find(d => d.driver_code === driver) || {}).driver_name || driver;
  return { driver: name, filters: { conditions: cond, team }, previous: { label: "First half (rounds 1–10)", ...a },
    current: { label: `Second half (rounds 11–${nRounds})`, ...b },
    change: a.pps != null && b.pps != null ? +(b.pps - a.pps).toFixed(2) : null };
}

const fmt = x => (x == null ? "n/a" : x.toFixed(2));
const n = (k, w) => `${k} ${w}${k === 1 ? "" : "s"}`;

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") { // status check, no secrets: open /api/ask in the browser
    try { const t = await loadTables(req.headers.host); const P = provider();
      return res.status(200).json({ ok: true, data_source: t.source, drivers: t.drivers.length, results: t.results.length, races: t.races.length, ai: P ? `${P.name} (${P.model})` : "NOT CONFIGURED: add GEMINI_API_KEY or GROQ_API_KEY in Vercel, then redeploy" });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); } }
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const driver = String(body.driver || "").toUpperCase().slice(0, 3);
    const cond = ["all", "dry", "wet"].includes(body.cond) ? body.cond : "all";
    const team = String(body.team || "all").slice(0, 40);

    // Read the same public tables the dashboard uses, from this deployment.
    const { results, sprint_results: sprints, races, drivers, source } = await loadTables(req.headers.host);
    if (!drivers.some(d => d.driver_code === driver)) return res.status(400).json({ error: "Unknown driver." });
    if (team !== "all" && !results.some(r => r.team === team)) return res.status(400).json({ error: "Unknown team." });

    const f = computeFigures({ results, sprints, races, drivers }, driver, cond, team);
    if (f.change == null) return res.status(200).json({ figures: f, explanation: null, error: "Not enough races in both halves for these filters." });

    const P = provider();
    if (!P) return res.status(503).json({ figures: f, error: "AI is not configured on the server (add GEMINI_API_KEY or GROQ_API_KEY in Vercel)." });

    const user =
      `Metric: Formula 1 points per start (race + sprint points ÷ races started), 2026 season.\n` +
      `Driver: ${f.driver}. Filters: conditions = ${cond}, team = ${team}.\n` +
      `Previous value, ${f.previous.label}: ${fmt(f.previous.pps)} points per start (${f.previous.points} points in ${n(f.previous.starts, "start")}, ${n(f.previous.retirements, "retirement")}, ${n(f.previous.wins, "win")}).\n` +
      `This value, ${f.current.label}: ${fmt(f.current.pps)} points per start (${f.current.points} points in ${n(f.current.starts, "start")}, ${n(f.current.retirements, "retirement")}, ${n(f.current.wins, "win")}).\n` +
      `Change: ${f.change > 0 ? "+" : ""}${f.change.toFixed(2)} points per start.`;

    let out;
    try { out = await callAI(P, { temperature: 0.2, max_tokens: 1500, reasoning_effort: "low",
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] }); }
    catch (e) { return res.status(502).json({ figures: f, error: e.message }); }
    const text = out.text;
    return res.status(200).json({ figures: f, explanation: text, model: out.model, provider: P.name });
  } catch (e) {
    return res.status(500).json({ error: e.name === "AbortError" ? "The AI took too long to answer (20 s)." : (/^Couldn't read/.test(e.message) ? e.message : "Something went wrong on the server.") });
  }
};

module.exports.computeFigures = computeFigures;
module.exports.parseCSV = parseCSV;
