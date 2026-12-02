// Vercel serverless function: POST /api/ask  ("Ask your data" chat)
// The server builds a small KPI table from the published CSVs, then sends Groq the context,
// the instructions, the table and the last three chat messages. GROQ_API_KEY stays in Vercel.

// Which AI to use: Google Gemini if GEMINI_API_KEY is set (free key at aistudio.google.com),
// otherwise Groq with GROQ_API_KEY. Both use the same OpenAI-style chat format. Keys stay in Vercel.
function provider() {
  if (process.env.GEMINI_API_KEY) return { name: "Google Gemini", key: process.env.GEMINI_API_KEY,
    url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions", model: process.env.AI_MODEL || "gemini-flash-latest" };
  if (process.env.GROQ_API_KEY) return { name: "Groq", key: process.env.GROQ_API_KEY,
    url: "https://api.groq.com/openai/v1/chat/completions", model: process.env.AI_MODEL || process.env.GROQ_MODEL || "openai/gpt-oss-20b" };
  return null;
}

const CONTEXT = `This app is a Formula 1 2026 season dashboard (22 races, through the Qatar Grand Prix on 29 Nov 2026). It tracks how each driver has scored this season.
The KPIs you can answer about, one row per driver:
- Total points: race points plus sprint points this season.
- Starts: races the driver started.
- Points per start: total points divided by starts.
- Wins: races finished in 1st place.
- Podiums: races finished in the top 3.
- Points finishes: races finished in the top 10.
- Retirements: races not finished or not classified (DNF/NC).
- Avg places gained: average of grid position minus finishing position (positive = moved forward).
- H1 and H2 points per start: points per start in rounds 1-10 (first half) and rounds 11-22 (second half).`;

const INSTRUCTIONS = `Answer only questions about these KPIs, using only the numbers in the table you are given. Never invent numbers, and never predict future races, results or championships. You may compare drivers, rank them and do simple arithmetic on the table, and you should name the KPI you used. Use the previous messages only to understand follow-up questions such as "and Russell?". If a question is about anything else, reply: "I can only answer questions about the 2026 driver KPIs in this dashboard." Answer in two sentences.`;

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

// One row per driver, same definitions as the dashboard (points = race + sprint).
function buildTable({ results, sprints, races, drivers }) {
  const sp = {}; sprints.forEach(s => sp[s.round + "|" + s.driver_code] = +s.sprint_points);
  const nRounds = Math.max(...races.map(r => +r.round));
  const by = {}; results.forEach(r => (by[r.driver_code] ||= []).push(r));
  const pps = rs => rs.length ? rs.reduce((a, r) => a + r.pts, 0) / rs.length : null;
  const rows = Object.entries(by).map(([d, rs]) => {
    rs.forEach(r => r.pts = +r.race_points + (sp[r.round + "|" + d] || 0));
    rs.sort((a, b) => +a.round - +b.round);
    const fin = r => (/^\d+$/.test(r.finish_position) ? +r.finish_position : null);
    const g = rs.filter(r => fin(r) != null && /^\d+$/.test(r.grid_position));
    const total = rs.reduce((a, r) => a + r.pts, 0);
    return {
      driver: (drivers.find(x => x.driver_code === d) || {}).driver_name || d,
      team: rs[rs.length - 1].team,
      points: total, starts: rs.length, pps: total / rs.length,
      wins: rs.filter(r => fin(r) === 1).length, podiums: rs.filter(r => fin(r) && fin(r) <= 3).length,
      pointsFinishes: rs.filter(r => fin(r) && fin(r) <= 10).length,
      retirements: rs.filter(r => r.status === "DNF/NC").length,
      gained: g.length ? g.reduce((a, r) => a + (+r.grid_position - fin(r)), 0) / g.length : null,
      h1: pps(rs.filter(r => +r.round <= 10)), h2: pps(rs.filter(r => +r.round >= 11))
    };
  }).sort((a, b) => b.points - a.points);
  return { nRounds, rows };
}

const f1 = x => (x == null ? "n/a" : x.toFixed(1)), f2 = x => (x == null ? "n/a" : x.toFixed(2));
function tableText(t) {
  const head = "Driver | Team | Total points | Starts | Points per start | Wins | Podiums | Points finishes | Retirements | Avg places gained | H1 pts/start | H2 pts/start";
  return [head].concat(t.rows.map(r => [r.driver, r.team, r.points, r.starts, f2(r.pps), r.wins, r.podiums, r.pointsFinishes, r.retirements, f1(r.gained), f2(r.h1), f2(r.h2)].join(" | "))).join("\n");
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method === "GET") { // status check, no secrets: open /api/ask in the browser
    try { const t = await loadTables(req.headers.host); const P = provider();
      return res.status(200).json({ ok: true, data_source: t.source, drivers: t.drivers.length, results: t.results.length, races: t.races.length, ai: P ? `${P.name} (${P.model})` : "NOT CONFIGURED: add GEMINI_API_KEY or GROQ_API_KEY in Vercel, then redeploy" });
    } catch (e) { return res.status(500).json({ ok: false, error: e.message }); } }
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const question = String(body.question || "").trim().slice(0, 500);
    if (!question) return res.status(400).json({ error: "Type a question first." });
    // Memory: only the last three messages, with roles checked and lengths capped.
    const history = (Array.isArray(body.history) ? body.history : []).slice(-3)
      .filter(m => m && (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map(m => ({ role: m.role, content: m.content.slice(0, 800) }));

    const { results, sprint_results: sprints, races, drivers, source } = await loadTables(req.headers.host);
    const table = buildTable({ results, sprints, races, drivers });

    const P = provider();
    if (!P) return res.status(503).json({ error: "AI is not configured on the server (add GEMINI_API_KEY or GROQ_API_KEY in Vercel)." });

    const system = `${CONTEXT}\n\nINSTRUCTIONS:\n${INSTRUCTIONS}\n\nKPI TABLE (2026 season, rounds 1-${table.nRounds}):\n${tableText(table)}`;
    let out;
    try { out = await callAI(P, { temperature: 0.1, max_tokens: 1500, reasoning_effort: "low",
        messages: [{ role: "system", content: system }, ...history, { role: "user", content: question }] }); }
    catch (e) { return res.status(502).json({ error: e.message }); }
    const answer = out.text;
    return res.status(200).json({ answer, model: out.model, provider: P.name, rounds: table.nRounds });
  } catch (e) {
    return res.status(500).json({ error: e.name === "AbortError" ? "The AI took too long to answer (20 s)." : (/^Couldn't read/.test(e.message) ? e.message : "Something went wrong on the server.") });
  }
};

module.exports.buildTable = buildTable;
module.exports.tableText = tableText;
module.exports.CONTEXT = CONTEXT;
module.exports.INSTRUCTIONS = INSTRUCTIONS;
module.exports.__parse = parseCSV;
module.exports.provider = provider;
module.exports.callAI = callAI;
module.exports.loadTables = loadTables;
