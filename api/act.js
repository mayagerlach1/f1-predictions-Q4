// POST /api/act  {decision: "approve"|"reject", approver, proposal, event}
// Only "approve" runs the action: it sends the email/task/issue to ACTION_EMAIL_TO through Resend
// (RESEND_API_KEY in Vercel). Every decision returns a record of who decided, when and which action.
const { ACTIONS } = require("./suggest.js");
const clean = (s, n) => String(s || "").replace(/[\r\n]+/g, " ").slice(0, n);

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");
  if (req.method !== "POST") return res.status(405).json({ error: "Use POST." });
  try {
    const b = typeof req.body === "string" ? JSON.parse(req.body || "{}") : (req.body || {});
    const decision = b.decision === "approve" ? "approved" : b.decision === "reject" ? "rejected" : null;
    const p = b.proposal || {}, e = b.event || {};
    if (!decision || !ACTIONS[p.action]) return res.status(400).json({ error: "Missing decision or unknown action." });
    const approver = clean(b.approver, 60).trim();
    if (!approver) return res.status(400).json({ error: "Type your name before deciding." });
    const record = { decision, by: approver, at: new Date().toISOString(), action: p.action, title: clean(p.title, 120), driver: clean(e.driver, 60), sent: false };
    if (decision === "rejected") return res.status(200).json({ record, message: "Rejected. Nothing was sent." });

    if (!process.env.RESEND_API_KEY || !process.env.ACTION_EMAIL_TO)
      return res.status(503).json({ record: { ...record, decision: "approved, not sent" }, error: "Email is not configured on the server (add RESEND_API_KEY and ACTION_EMAIL_TO in Vercel)." });
    const prefix = { email: "[F1 Pit Wall] ", task: "[F1 TASK] ", issue: "[F1 DATA ISSUE] " }[p.action];
    const text = `${clean(p.draft, 800)}\n\nWhat happened: ${e.driver} scored ${e.recent_pps} points per start in rounds ${e.rounds}, vs ${e.before_pps} before (${e.change_pct}%).\nAction: ${ACTIONS[p.action]}\n\nApproved by ${approver} at ${record.at}. Proposed by AI, sent only after approval.`;
    const r = await fetch("https://api.resend.com/emails", { method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.RESEND_API_KEY}` },
      body: JSON.stringify({ from: process.env.ACTION_EMAIL_FROM || "F1 Pit Wall <onboarding@resend.dev>", to: [process.env.ACTION_EMAIL_TO], subject: prefix + clean(p.title, 100), text }) });
    const d = await r.json().catch(() => ({}));
    if (!r.ok) return res.status(502).json({ record: { ...record, decision: "approved, not sent" }, error: `Email service error: ${clean(d.message || r.status, 160)}` });
    return res.status(200).json({ record: { ...record, sent: true, email_id: d.id }, message: "Approved and sent." });
  } catch (err) { return res.status(500).json({ error: "Something went wrong on the server." }); }
};
