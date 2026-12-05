require('dotenv').config();
const express = require('express');
const cors = require('cors');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const Database = require('better-sqlite3');

const { PORT = 4000, JWT_SECRET, FAL_KEY, ADMIN_EMAIL, SIGNUP_CREDITS = 50, CORS_ORIGIN = '*' } = process.env;
if (!JWT_SECRET) throw new Error('JWT_SECRET .env में सेट करें');

const db = new Database('dopamix.db');
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS users(id INTEGER PRIMARY KEY, email TEXT UNIQUE NOT NULL, pass TEXT NOT NULL,
  role TEXT DEFAULT 'user', credits INTEGER DEFAULT 0, banned INTEGER DEFAULT 0, created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, user_id INTEGER NOT NULL, type TEXT, prompt TEXT, params TEXT,
  status TEXT DEFAULT 'queued', status_url TEXT, response_url TEXT, result_url TEXT, cost INTEGER, error TEXT,
  created TEXT DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE IF NOT EXISTS features(key TEXT PRIMARY KEY, enabled INTEGER DEFAULT 1);
CREATE TABLE IF NOT EXISTS logs(id INTEGER PRIMARY KEY, user_id INTEGER, action TEXT, detail TEXT, created TEXT DEFAULT CURRENT_TIMESTAMP);
`);
['text_to_video', 'image_to_video'].forEach(k => db.prepare('INSERT OR IGNORE INTO features(key) VALUES(?)').run(k));

// मॉडल और क्रेडिट कीमत (Smart Cost Estimator का आधार)
const MODELS = {
  text_to_video: { id: process.env.MODEL_TEXT_TO_VIDEO, perSecond: 4 },
  image_to_video: { id: process.env.MODEL_IMAGE_TO_VIDEO, perSecond: 5 },
};
const estimate = (type, seconds) => Math.ceil((MODELS[type]?.perSecond || 5) * seconds);
const log = (uid, action, detail = '') => db.prepare('INSERT INTO logs(user_id,action,detail) VALUES(?,?,?)').run(uid, action, detail);

const app = express();
app.set('trust proxy', 1); // Render/Railway proxy के पीछे सही IP के लिए
app.use(helmet());
app.use(cors({ origin: CORS_ORIGIN }));
app.use(express.json({ limit: '2mb' }));
app.use('/api/auth', rateLimit({ windowMs: 15 * 60 * 1000, max: 30 }));
app.use('/api', rateLimit({ windowMs: 60 * 1000, max: 120 }));

const sign = u => jwt.sign({ id: u.id, role: u.role }, JWT_SECRET, { expiresIn: '7d' });
const auth = (req, res, next) => {
  try {
    const p = jwt.verify((req.headers.authorization || '').replace('Bearer ', ''), JWT_SECRET);
    const u = db.prepare('SELECT id,email,role,credits,banned FROM users WHERE id=?').get(p.id);
    if (!u || u.banned) return res.status(403).json({ error: 'Account unavailable' });
    req.user = u; next();
  } catch { res.status(401).json({ error: 'Login required' }); }
};
const admin = (req, res, next) => req.user.role === 'admin' ? next() : res.status(403).json({ error: 'Admin only' });

// ---------- Auth ----------
app.post('/api/auth/register', (req, res) => {
  const { email, password } = req.body || {};
  if (!/^\S+@\S+\.\S+$/.test(email || '') || (password || '').length < 8)
    return res.status(400).json({ error: 'सही ईमेल और कम से कम 8 अक्षर का पासवर्ड दें' });
  try {
    const role = email.toLowerCase() === (ADMIN_EMAIL || '').toLowerCase() ? 'admin' : 'user';
    const r = db.prepare('INSERT INTO users(email,pass,role,credits) VALUES(?,?,?,?)')
      .run(email.toLowerCase(), bcrypt.hashSync(password, 10), role, Number(SIGNUP_CREDITS));
    const u = { id: r.lastInsertRowid, role };
    log(u.id, 'register');
    res.json({ token: sign(u) });
  } catch { res.status(409).json({ error: 'ईमेल पहले से मौजूद है' }); }
});
app.post('/api/auth/login', (req, res) => {
  const { email, password } = req.body || {};
  const u = db.prepare('SELECT * FROM users WHERE email=?').get((email || '').toLowerCase());
  if (!u || !bcrypt.compareSync(password || '', u.pass)) return res.status(401).json({ error: 'गलत ईमेल या पासवर्ड' });
  if (u.banned) return res.status(403).json({ error: 'Account banned' });
  log(u.id, 'login');
  res.json({ token: sign(u) });
});
app.get('/api/me', auth, (req, res) => res.json(req.user));
app.get('/api/features', auth, (req, res) =>
  res.json(Object.fromEntries(db.prepare('SELECT * FROM features').all().map(f => [f.key, !!f.enabled]))));

// ---------- Cost Estimator ----------
app.post('/api/estimate', auth, (req, res) => {
  const { type, seconds = 5 } = req.body || {};
  if (!MODELS[type]) return res.status(400).json({ error: 'Unknown type' });
  res.json({ credits: estimate(type, Number(seconds)) });
});

// ---------- Video generation (fal.ai queue) ----------
const falHeaders = () => ({ Authorization: `Key ${FAL_KEY}`, 'Content-Type': 'application/json' });

app.post('/api/videos', auth, async (req, res) => {
  const { type, prompt, imageUrl, seconds = 5, aspectRatio = '16:9' } = req.body || {};
  const m = MODELS[type];
  if (!m || !m.id) return res.status(400).json({ error: 'Unknown or unconfigured type' });
  if (!db.prepare('SELECT enabled FROM features WHERE key=?').get(type)?.enabled)
    return res.status(403).json({ error: 'यह फीचर अभी बंद है' });
  if (!prompt || prompt.length > 2000) return res.status(400).json({ error: 'Prompt required (max 2000 chars)' });
  if (type === 'image_to_video' && !/^https:\/\//.test(imageUrl || '')) return res.status(400).json({ error: 'https imageUrl required' });
  if (!FAL_KEY) return res.status(500).json({ error: 'FAL_KEY not configured' });

  const sec = Math.min(Math.max(Number(seconds) || 5, 1), 10);
  const cost = estimate(type, sec);
  // एटॉमिक क्रेडिट कटौती
  const paid = db.prepare('UPDATE users SET credits=credits-? WHERE id=? AND credits>=?').run(cost, req.user.id, cost);
  if (!paid.changes) return res.status(402).json({ error: 'क्रेडिट कम हैं', needed: cost });

  const job = db.prepare('INSERT INTO jobs(user_id,type,prompt,params,cost) VALUES(?,?,?,?,?)')
    .run(req.user.id, type, prompt, JSON.stringify({ sec, aspectRatio }), cost);
  try {
    const input = { prompt, duration: String(sec), aspect_ratio: aspectRatio, ...(imageUrl && { image_url: imageUrl }) };
    const r = await fetch(`https://queue.fal.run/${m.id}`, { method: 'POST', headers: falHeaders(), body: JSON.stringify(input) });
    const d = await r.json();
    if (!r.ok) throw new Error(d.detail || 'fal.ai error');
    db.prepare("UPDATE jobs SET status='processing',status_url=?,response_url=? WHERE id=?").run(d.status_url, d.response_url, job.lastInsertRowid);
    log(req.user.id, 'video_submit', `job ${job.lastInsertRowid}`);
    res.json({ jobId: job.lastInsertRowid, cost });
  } catch (e) {
    refund(job.lastInsertRowid, String(e.message));
    res.status(502).json({ error: 'Generation शुरू नहीं हो पाई, क्रेडिट वापस किए गए' });
  }
});

function refund(jobId, err) {
  const j = db.prepare('SELECT * FROM jobs WHERE id=?').get(jobId);
  if (!j || j.status === 'failed') return;
  db.prepare("UPDATE jobs SET status='failed',error=? WHERE id=?").run(err, jobId);
  db.prepare('UPDATE users SET credits=credits+? WHERE id=?').run(j.cost, j.user_id);
}

app.get('/api/videos', auth, (req, res) =>
  res.json(db.prepare('SELECT id,type,prompt,status,result_url,cost,created FROM jobs WHERE user_id=? ORDER BY id DESC LIMIT 100').all(req.user.id)));

app.get('/api/videos/:id', auth, async (req, res) => {
  const j = db.prepare('SELECT * FROM jobs WHERE id=? AND user_id=?').get(req.params.id, req.user.id);
  if (!j) return res.status(404).json({ error: 'Not found' });
  if (j.status === 'processing') {
    try {
      const s = await (await fetch(j.status_url, { headers: falHeaders() })).json();
      if (s.status === 'COMPLETED') {
        const out = await (await fetch(j.response_url, { headers: falHeaders() })).json();
        const url = out?.video?.url;
        if (url) { db.prepare("UPDATE jobs SET status='done',result_url=? WHERE id=?").run(url, j.id); j.status = 'done'; j.result_url = url; }
        else { refund(j.id, 'No video in result'); j.status = 'failed'; }
      } else if (s.status === 'FAILED' || s.error) { refund(j.id, 'Provider failed'); j.status = 'failed'; }
    } catch { /* अगली पोलिंग पर फिर कोशिश */ }
  }
  res.json({ id: j.id, status: j.status, resultUrl: j.result_url, cost: j.cost });
});

// ---------- Admin ----------
app.get('/api/admin/users', auth, admin, (_q, res) =>
  res.json(db.prepare('SELECT id,email,role,credits,banned,created FROM users ORDER BY id DESC').all()));
app.post('/api/admin/users/:id/credits', auth, admin, (req, res) => {
  const amt = parseInt(req.body?.amount, 10);
  if (!Number.isFinite(amt)) return res.status(400).json({ error: 'amount required' });
  db.prepare('UPDATE users SET credits=MAX(0,credits+?) WHERE id=?').run(amt, req.params.id);
  log(req.user.id, 'admin_credits', `${req.params.id}:${amt}`); res.json({ ok: true });
});
app.post('/api/admin/users/:id/ban', auth, admin, (req, res) => {
  db.prepare('UPDATE users SET banned=? WHERE id=?').run(req.body?.banned ? 1 : 0, req.params.id);
  log(req.user.id, 'admin_ban', req.params.id); res.json({ ok: true });
});
app.put('/api/admin/features/:key', auth, admin, (req, res) => {
  db.prepare('INSERT INTO features(key,enabled) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET enabled=excluded.enabled')
    .run(req.params.key, req.body?.enabled ? 1 : 0);
  log(req.user.id, 'admin_feature', req.params.key); res.json({ ok: true });
});
app.get('/api/admin/logs', auth, admin, (_q, res) => res.json(db.prepare('SELECT * FROM logs ORDER BY id DESC LIMIT 200').all()));

app.get('/api/health', (_q, res) => res.json({ ok: true }));
app.use((err, _q, res, _n) => { console.error(err); res.status(500).json({ error: 'Server error' }); });
app.listen(PORT, () => console.log(`DOPAMIX API :${PORT}`));
