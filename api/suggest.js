// GET /api/suggest?limit=50&pick=0  ("AI proposes, you approve")
// Rule, checked every time the dashboard loads: a top-10 driver's points per start in the last
// 4 races dropped more than `limit` % compared with their average before that. If it is met, the
// AI picks ONE action from a fixed list and writes a short draft. Nothing is sent here.
const { provider, callAI, loadTables } = require("./ask.js");

const ACTIONS = {
  email: "Email me (the fantasy team manager) about the driver",
  task: "Create a task for me to review this driver's fantasy pick",
  issue: "Open a data issue if the numbers look wrong and need checking"
};

function checkRule(t, limit) {
  const sp = {}; t.sprint_results.forEach(s => sp[s.round + "|" + s.driver_code] = +s.sprint_points);
  const last = Math.max(...t.races.map(r => +r.round)), from = last - 3;
  const pts = {}; t.results.forEach(r => (pts[r.driver_code] ||= []).push({ rd: +r.round, p: +r.race_points + (sp[r.round + "|" + r.driver_code] || 0) }));
  const total = d => pts[d].reduce((a, r) => a + r.p, 0);
  const top10 = Object.keys(pts).sort((a, b) => total(b) - total(a)).slice(0, 10);
  const name = d => (t.drivers.find(x => x.driver_code === d) || {}).driver_name || d;
  return top10.map(d => {
    const recent = pts[d].filter(r => r.rd >= from), before = pts[d].filter(r => r.rd < from);
    const a = recent.reduce((x, r) => x + r.p, 0) / recent.length, b = before.reduce((x, r) => x + r.p, 0) / before.length;
    return { code: d, driver: name(d), recent_pps: +a.toFixed(2), before_pps: +b.toFixed(2), change_pct: Math.round((a - b) / b * 100),
      recent_points: recent.sort((x, y) => x.rd - y.rd).map(r => r.p), rounds: `${from}-${last}`, before_rounds: `1-${from - 1}` };
  }).filter(x => x.change_pct <= -limit).sort((a, b) => a.change_pct - b.change_pct);
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  try {
    const q = new URL(req.url, "http://x").searchParams;
    const limit = Math.min(90, Math.max(1, +q.get("limit") || 50)), pick = Math.max(0, +q.get("pick") || 0);
    const t = await loadTables(req.headers.host);
    const hits = checkRule(t, limit);
    const rule = `A top-10 driver's points per start in the last 4 races dropped more than ${limit}% compared with their average before that.`;
    if (!hits.length || pick >= hits.length) return res.status(200).json({ triggered: false, rule, limit, count: hits.length });
    const e = hits[pick];
    const P = provider();
    if (!P) return res.status(503).json({ triggered: true, rule, limit, count: hits.length, event: e, error: "AI is not configured on the server." });
    const system = `You are an assistant inside a Formula 1 fantasy dashboard. Use only the numbers provided. Choose exactly ONE action from this list: ${Object.entries(ACTIONS).map(([k, v]) => `${k} = ${v}`).join("; ")}. Never change or correct data yourself. Reply ONLY with JSON: {"action":"email|task|issue","title":"max 10 words","draft":"max 3 sentences, with the numbers","reason":"one short sentence"}.`;
    const user = `Rule met: ${rule}\nDriver: ${e.driver}. Points per start in rounds ${e.rounds}: ${e.recent_pps} (race points ${e.recent_points.join(", ")}). Before that, rounds ${e.before_rounds}: ${e.before_pps} points per start. Change: ${e.change_pct}%.`;
    let out;
    try { out = await callAI(P, { temperature: 0.2, max_tokens: 1500, reasoning_effort: "low", messages: [{ role: "system", content: system }, { role: "user", content: user }] }); }
    catch (err) { return res.status(502).json({ triggered: true, rule, limit, count: hits.length, event: e, error: err.message }); }
    let p; try { p = JSON.parse(out.text.replace(/^```(json)?|```$/g, "").trim().match(/\{[\s\S]*\}/)[0]); } catch (err) { p = null; }
    if (!p || !ACTIONS[p.action]) return res.status(502).json({ triggered: true, rule, limit, count: hits.length, event: e, error: "The AI did not return a valid action from the list." });
    const proposal = { action: p.action, action_label: ACTIONS[p.action], title: String(p.title || "").slice(0, 120), draft: String(p.draft || "").slice(0, 800), reason: String(p.reason || "").slice(0, 300) };
    return res.status(200).json({ triggered: true, rule, limit, count: hits.length, pick, event: e, proposal, model: out.model, provider: P.name });
  } catch (err) {
    return res.status(500).json({ error: /^Couldn't read/.test(err.message) ? err.message : "Something went wrong on the server." });
  }
};
module.exports.ACTIONS = ACTIONS;
module.exports.checkRule = checkRule;
