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
  const head = rows.shift();
  return rows.filter(r => r.length === head.length).map(r => Object.fromEntries(head.map((h, i) => [h, r[i]])));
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
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  try {
    const body = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const driver = String(body.driver || "").toUpperCase().slice(0, 3);
    const cond = ["all", "dry", "wet"].includes(body.cond) ? body.cond : "all";
    const team = String(body.team || "all").slice(0, 40);

    // Read the same public tables the dashboard uses, from this deployment.
    const base = `https://${req.headers.host}/data/`;
    const get = async t => { const r = await fetch(base + t + ".csv"); if (!r.ok) throw new Error("data " + t); return parseCSV(await r.text()); };
    const [results, sprints, races, drivers] = await Promise.all(["results", "sprint_results", "races", "drivers"].map(get));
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

    const ctrl = new AbortController(); const timer = setTimeout(() => ctrl.abort(), 20000);
    const r = await fetch(P.url, {
      method: "POST", signal: ctrl.signal,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${P.key}` },
      body: JSON.stringify({ model: P.model, temperature: 0.2, max_tokens: 1500, reasoning_effort: "low",
        messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] })
    }).finally(() => clearTimeout(timer));
    const data = await r.json().catch(() => ({}));
    if (!r.ok) {
      const msg = (data.error && data.error.message) || `HTTP ${r.status}`;
      return res.status(502).json({ figures: f, error: `The AI service returned an error: ${msg.slice(0, 160)}` });
    }
    const text = ((data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || "").trim();
    if (!text) return res.status(502).json({ figures: f, error: "The AI returned an empty answer." });
    return res.status(200).json({ figures: f, explanation: text, model: P.model, provider: P.name });
  } catch (e) {
    return res.status(500).json({ error: e.name === "AbortError" ? "The AI took too long to answer (20 s)." : "Something went wrong on the server." });
  }
};

module.exports.computeFigures = computeFigures;
module.exports.parseCSV = parseCSV;
