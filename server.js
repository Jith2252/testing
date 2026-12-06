"use strict";
const crypto = require("crypto");
const path = require("path");
const express = require("express");
const compression = require("compression");
const { pool, init } = require("./db");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
app.use(compression());
app.use((req, res, next) => {
  res.set({
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "same-origin",
    // The exam page needs camera + microphone for its own origin only.
    "Permissions-Policy": "camera=(self), microphone=(self), geolocation=()",
  });
  next();
});
// Heroku terminates TLS at the router; camera access needs https, so redirect.
app.use((req, res, next) => {
  if (process.env.NODE_ENV === "production" && req.headers["x-forwarded-proto"] === "http") {
    return res.redirect(301, "https://" + req.headers.host + req.originalUrl);
  }
  next();
});

const MAXQ = 10;
const UNIS = ["ulaw", "teesside"];
const MAX_REC_BYTES = 80 * 1024 * 1024;
const RETENTION_DAYS = Math.max(1, parseInt(process.env.RETENTION_DAYS, 10) || 30);
const ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // no 0/O/1/I
const CODE_RE = /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/;

function newCode() {
  const b = crypto.randomBytes(12);
  let s = "";
  for (let i = 0; i < 12; i++) s += ALPHABET[b[i] % ALPHABET.length];
  return s.slice(0, 4) + "-" + s.slice(4, 8) + "-" + s.slice(8);
}
const wrap = (fn) => (req, res, next) => fn(req, res, next).catch(next);

/* very small per-IP limiter for session creation */
const hits = new Map();
function limitCreate(req, res, next) {
  const now = Date.now(), ip = req.ip, win = 60 * 60 * 1000, max = 60;
  const arr = (hits.get(ip) || []).filter((t) => now - t < win);
  if (arr.length >= max) return res.status(429).json({ error: "Too many new sessions from this network. Try again later." });
  arr.push(now); hits.set(ip, arr); next();
}
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 3600000)) hits.delete(k); }, 600000).unref();

function cleanState(b) {
  const str = (v, n) => (typeof v === "string" ? v.slice(0, n) : "");
  const answers = Array.from({ length: MAXQ }, (_, i) => str(Array.isArray(b.answers) ? b.answers[i] : "", 100000));
  const qs = Array.isArray(b.qs)
    ? b.qs.filter((x) => x && typeof x.q === "string" && typeof x.t === "string").slice(0, MAXQ)
        .map((x) => ({ id: parseInt(x.id, 10) || 0, cat: str(x.cat, 20), t: str(x.t, 200), q: str(x.q, 600) }))
    : null;
  const rec = Array.from({ length: MAXQ }, (_, i) => {
    const r = Array.isArray(b.rec) ? b.rec[i] : null;
    return r && typeof r === "object"
      ? { dur: Math.max(0, Math.min(600, +r.dur || 0)), type: str(r.type, 80), size: Math.max(0, +r.size || 0) }
      : null;
  });
  return {
    name: str(b.name, 120).trim(),
    exam_date: /^\d{4}-\d{2}-\d{2}$/.test(b.date || "") ? b.date : "",
    mode: b.mode === "voice" ? "voice" : "type",
    uni: UNIS.includes(b.uni) ? b.uni : null,
    course: typeof b.course === "string" ? str(b.course, 150).trim() : null,
    campus: typeof b.campus === "string" ? str(b.campus, 80).trim() : null,
    intake: typeof b.intake === "string" ? str(b.intake, 40).trim() : null,
    qs: qs && qs.length ? qs : null,
    stage: ["exam", "review"].includes(b.stage) ? b.stage : "exam",
    cur: Math.min(MAXQ - 1, Math.max(0, parseInt(b.cur, 10) || 0)),
    answers, rec,
    final_text: b.final ? str(b.final, 80) : null,
  };
}
const toClient = (r) => ({
  code: r.code, name: r.name, date: r.exam_date, mode: r.mode, stage: r.stage, cur: r.cur,
  uni: r.uni, course: r.course, campus: r.campus, intake: r.intake, qs: r.qs,
  answers: r.answers, rec: r.rec, final: r.final_text, submitted_at: r.submitted_at,
});

function codeParam(req, res, next) {
  const code = String(req.params.code || "").toUpperCase();
  if (!CODE_RE.test(code)) return res.status(400).json({ error: "Invalid code." });
  req.code = code; next();
}

/* ---------- candidate API ---------- */
app.get("/healthz", wrap(async (req, res) => { await pool.query("SELECT 1"); res.json({ ok: true }); }));

app.post("/api/sessions", limitCreate, express.json({ limit: "2mb" }), wrap(async (req, res) => {
  const s = cleanState(req.body || {});
  if (!s.name) return res.status(400).json({ error: "Name is required." });
  for (let attempt = 0; attempt < 5; attempt++) {
    const code = newCode();
    try {
      await pool.query(
        `INSERT INTO sessions (code,name,exam_date,mode,stage,cur,answers,rec,uni,course,campus,intake,qs)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,COALESCE($9,'ulaw'),COALESCE($10,''),COALESCE($11,''),COALESCE($12,''),$13)`,
        [code, s.name, s.exam_date, s.mode, s.stage, s.cur, JSON.stringify(s.answers), JSON.stringify(s.rec),
         s.uni, s.course, s.campus, s.intake, s.qs ? JSON.stringify(s.qs) : null]
      );
      return res.status(201).json({ code });
    } catch (e) { if (e.code !== "23505") throw e; }
  }
  res.status(500).json({ error: "Could not allocate a code." });
}));

app.get("/api/sessions/:code", codeParam, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM sessions WHERE code=$1", [req.code]);
  if (!rows[0]) return res.status(404).json({ error: "No exam found for that code." });
  const r = await pool.query("SELECT q FROM recordings WHERE code=$1 ORDER BY q", [req.code]);
  const out = toClient(rows[0]);
  out.recorded = r.rows.map((x) => x.q);
  res.set("Cache-Control", "no-store").json(out);
}));

app.put("/api/sessions/:code", codeParam, express.json({ limit: "2mb" }), wrap(async (req, res) => {
  const s = cleanState(req.body || {});
  if (!s.name) return res.status(400).json({ error: "Name is required." });
  const { rowCount } = await pool.query(
    `UPDATE sessions SET name=$2,exam_date=$3,mode=$4,stage=$5,cur=$6,answers=$7,rec=$8,final_text=$9,
       uni=COALESCE($10,uni),course=COALESCE($11,course),campus=COALESCE($12,campus),intake=COALESCE($13,intake),qs=COALESCE($14,qs),updated_at=now() WHERE code=$1`,
    [req.code, s.name, s.exam_date, s.mode, s.stage, s.cur, JSON.stringify(s.answers), JSON.stringify(s.rec), s.final_text,
     s.uni, s.course, s.campus, s.intake, s.qs ? JSON.stringify(s.qs) : null]
  );
  if (!rowCount) return res.status(404).json({ error: "No exam found for that code." });
  res.json({ ok: true });
}));

app.post("/api/sessions/:code/submit", codeParam, wrap(async (req, res) => {
  const { rowCount } = await pool.query("UPDATE sessions SET submitted_at=now(),updated_at=now() WHERE code=$1", [req.code]);
  if (!rowCount) return res.status(404).json({ error: "No exam found for that code." });
  res.json({ ok: true });
}));

app.delete("/api/sessions/:code", codeParam, wrap(async (req, res) => {
  await pool.query("DELETE FROM sessions WHERE code=$1", [req.code]);
  res.json({ ok: true });
}));

const qParam = (req, res, next) => {
  const q = parseInt(req.params.q, 10);
  if (!(q >= 0 && q < MAXQ)) return res.status(400).json({ error: "Invalid question." });
  req.q = q; next();
};

app.put("/api/sessions/:code/recordings/:q", codeParam, qParam,
  express.raw({ type: () => true, limit: MAX_REC_BYTES }),
  wrap(async (req, res) => {
    const data = req.body;
    if (!Buffer.isBuffer(data) || !data.length) return res.status(400).json({ error: "Empty recording." });
    const mime = String(req.headers["content-type"] || "video/webm").split(";")[0].trim();
    // keep the codecs parameter if present, but only for audio/video types
    if (!/^(video|audio)\//.test(mime)) return res.status(415).json({ error: "Only audio/video uploads are accepted." });
    const full = String(req.headers["content-type"] || mime).slice(0, 80);
    const ex = await pool.query("SELECT 1 FROM sessions WHERE code=$1", [req.code]);
    if (!ex.rowCount) return res.status(404).json({ error: "No exam found for that code." });
    await pool.query(
      `INSERT INTO recordings (code,q,mime,size,data) VALUES ($1,$2,$3,$4,$5)
       ON CONFLICT (code,q) DO UPDATE SET mime=EXCLUDED.mime,size=EXCLUDED.size,data=EXCLUDED.data,created_at=now()`,
      [req.code, req.q, full, data.length, data]
    );
    await pool.query("UPDATE sessions SET updated_at=now() WHERE code=$1", [req.code]);
    res.json({ ok: true, size: data.length });
  })
);

async function sendRecording(req, res, download) {
  const { rows } = await pool.query("SELECT mime,size,data FROM recordings WHERE code=$1 AND q=$2", [req.code, req.q]);
  if (!rows[0]) return res.status(404).json({ error: "No recording." });
  const { mime, data } = rows[0];
  res.set({ "Content-Type": mime, "Cache-Control": "private, no-store", "Accept-Ranges": "none" });
  if (download) res.set("Content-Disposition", `attachment; filename="${req.code}_Q${req.q + 1}.${/mp4/.test(mime) ? "mp4" : "webm"}"`);
  res.send(data);
}
app.get("/api/sessions/:code/recordings/:q", codeParam, qParam, wrap((req, res) => sendRecording(req, res, false)));

app.delete("/api/sessions/:code/recordings/:q", codeParam, qParam, wrap(async (req, res) => {
  await pool.query("DELETE FROM recordings WHERE code=$1 AND q=$2", [req.code, req.q]);
  res.json({ ok: true });
}));

/* ---------- admin (examiner) ---------- */
const QUESTIONS = [
  "Why did you choose the UK? How is studying in the UK different from studying in your home country?",
  "What other English-speaking countries did you consider, and why did you not choose them?",
  "Tell me about the University of Law and explain how you researched it.",
  "What other universities did you research, and why did you choose ULaw instead?",
  "Tell me about your chosen course and how it connects with your academic and professional background.",
  "Explain the course modules and how they support your future career goals.",
  "Why can't you study this course online or in your home country?",
  "Which company would you like to work for after graduation, in what role, and why?",
];
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
function admin(req, res, next) {
  const pw = process.env.ADMIN_PASSWORD;
  if (!pw) return res.status(404).send("Admin page is disabled. Set the ADMIN_PASSWORD config var to enable it.");
  const h = req.headers.authorization || "";
  const [u, ...rest] = Buffer.from(h.replace(/^Basic /i, ""), "base64").toString().split(":");
  const p = rest.join(":");
  const ok = (a, b) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && crypto.timingSafeEqual(x, y); };
  if (h.startsWith("Basic ") && ok(u, "admin") && ok(p, pw)) return next();
  res.set("WWW-Authenticate", 'Basic realm="CAS admin"').status(401).send("Authentication required.");
}
const page = (title, body) => `<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<style>body{font:15px/1.5 system-ui,Segoe UI,Arial,sans-serif;margin:0;background:#f3f5f9;color:#16202f}header{background:#0b1f44;color:#fff;padding:12px 20px}header a{color:#fff;text-decoration:none;font-weight:700}main{max-width:1000px;margin:20px auto;padding:0 16px}table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #d9dfea}th,td{padding:8px 10px;border-bottom:1px solid #e6eaf2;text-align:left;font-size:14px}th{background:#f4f7fc}.q{background:#fff;border:1px solid #d9dfea;border-radius:10px;margin:14px 0;padding:14px 18px}.q h3{margin:0 0 6px;font-size:16px;color:#0b1f44}pre{white-space:pre-wrap;font:inherit;margin:8px 0}video{max-width:100%;width:480px;background:#000;border-radius:8px}a{color:#1d4ed8}</style>
<header><a href="/admin">CAS exam – examiner view</a></header><main>${body}</main>`;

app.get("/admin", admin, wrap(async (req, res) => {
  const { rows } = await pool.query(`SELECT s.code,s.name,s.mode,s.uni,s.qs,s.answers,s.rec,s.submitted_at,s.updated_at,
    (SELECT count(*) FROM recordings r WHERE r.code=s.code) AS recs FROM sessions s ORDER BY s.updated_at DESC LIMIT 500`);
  const tr = rows.map((r) => {
    const total = (r.qs && r.qs.length) || 8;
    const n = r.answers.slice(0, total).filter((a, i) => (a || "").trim() || r.rec[i]).length;
    return `<tr><td><a href="/admin/s/${esc(r.code)}">${esc(r.code)}</a></td><td>${esc(r.name)}</td><td>${r.uni === "teesside" ? "Teesside" : "ULaw"}</td><td>${r.mode === "voice" ? "Voice" : "Typed"}</td><td>${n}/${total}</td><td>${r.recs}</td><td>${r.submitted_at ? "Yes" : "No"}</td><td>${esc(new Date(r.updated_at).toISOString().replace("T", " ").slice(0, 16))} UTC</td></tr>`;
  }).join("");
  res.send(page("Examiner", `<h2>Candidates (${rows.length})</h2><table><tr><th>Code</th><th>Name</th><th>University</th><th>Mode</th><th>Answered</th><th>Recordings</th><th>Submitted</th><th>Last update</th></tr>${tr || "<tr><td colspan=8>No sessions yet.</td></tr>"}</table><p>Data older than ${RETENTION_DAYS} days is deleted automatically.</p>`));
}));

app.get("/admin/s/:code", admin, codeParam, wrap(async (req, res) => {
  const { rows } = await pool.query("SELECT * FROM sessions WHERE code=$1", [req.code]);
  if (!rows[0]) return res.status(404).send(page("Not found", "<p>No such session.</p>"));
  const s = rows[0];
  const recs = new Set((await pool.query("SELECT q FROM recordings WHERE code=$1", [req.code])).rows.map((x) => x.q));
  const list = s.qs && s.qs.length ? s.qs.map((x) => x.q) : QUESTIONS;
  const qs = list.map((q, i) => `<div class=q><h3>Q${i + 1}. ${esc(q)}</h3>${recs.has(i) ? `<video controls preload=none src="/admin/rec/${esc(req.code)}/${i}"></video><div><a href="/admin/rec/${esc(req.code)}/${i}?download=1">Download recording</a></div>` : ""}<pre>${esc((s.answers[i] || "").trim() || (recs.has(i) ? "(recording only – no transcript)" : "No answer provided."))}</pre></div>`).join("");
  res.send(page(s.name, `<h2>${esc(s.name)}</h2><p>Code <b>${esc(s.code)}</b> · ${s.uni === "teesside" ? "Teesside University" : "The University of Law"}${s.course ? " · " + esc(s.course) : ""}${s.campus ? ", " + esc(s.campus) : ""}${s.intake ? " (" + esc(s.intake) + ")" : ""} · ${s.mode === "voice" ? "Voice & video exam" : "Typed exam"} · Exam date: ${esc(s.exam_date || "not specified")} · Submitted: ${s.submitted_at ? esc(new Date(s.submitted_at).toISOString()) : "no"}</p>${qs}`));
}));

app.get("/admin/rec/:code/:q", admin, codeParam, qParam, wrap((req, res) => sendRecording(req, res, !!req.query.download)));

/* ---------- static front end ---------- */
app.use(express.static(path.join(__dirname, "public"), { maxAge: "5m", index: "index.html" }));
app.use("/api", (req, res) => res.status(404).json({ error: "Not found." }));
app.use((err, req, res, next) => {
  if (err && err.type === "entity.too.large") return res.status(413).json({ error: "Upload too large." });
  console.error(err);
  res.status(500).json({ error: "Server error." });
});

async function purge() {
  try {
    const r = await pool.query("DELETE FROM sessions WHERE updated_at < now() - ($1 || ' days')::interval", [String(RETENTION_DAYS)]);
    if (r.rowCount) console.log(`Purged ${r.rowCount} expired session(s).`);
  } catch (e) { console.error("Purge failed:", e.message); }
}

const PORT = process.env.PORT || 3000;
init().then(() => {
  app.listen(PORT, () => console.log(`CAS exam listening on ${PORT}`));
  purge(); setInterval(purge, 6 * 3600 * 1000).unref();
}).catch((e) => { console.error("Startup failed:", e); process.exit(1); });
