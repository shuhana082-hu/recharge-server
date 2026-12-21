'use strict';
require('dotenv').config();

const path = require('path');
const express = require('express');
const helmet = require('helmet');
const rateLimit = require('express-rate-limit');

const db = require('./db');
const L = require('./lib');
const api = require('./api');
const admin = require('./admin');
const agent = require('./agent');

const app = express();
app.set('trust proxy', 1); // Render প্রক্সির পেছনে চলে

app.use(helmet({
  contentSecurityPolicy: {
    useDefaults: false,
    directives: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'", "'unsafe-inline'"],
      scriptSrcAttr: ["'unsafe-inline'"],
      styleSrc: ["'self'", "'unsafe-inline'", 'https://fonts.googleapis.com'],
      fontSrc: ["'self'", 'https://fonts.gstatic.com'],
      imgSrc: ["'self'", 'data:'],
      connectSrc: ["'self'"],
      manifestSrc: ["'self'"],
      workerSrc: ["'self'"],
      frameAncestors: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  },
  crossOriginEmbedderPolicy: false,
}));
app.use(express.json({ limit: '50kb' }));

// রেট লিমিট: ব্রুট ফোর্স ও স্প্যাম ঠেকাতে
// (মোবাইল নেটওয়ার্কে অনেকে একই IP শেয়ার করে, তাই লগইনে শুধু ব্যর্থ চেষ্টা গোনা হয়)
const authLimiter = rateLimit({
  windowMs: 10 * 60 * 1000, limit: 20, skipSuccessfulRequests: true, standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'অনেকবার চেষ্টা করেছেন, ১০ মিনিট পরে আবার চেষ্টা করুন' },
});
const apiLimiter = rateLimit({
  windowMs: 60 * 1000, limit: 600, standardHeaders: true, legacyHeaders: false,
  message: { ok: false, error: 'অনেক রিকোয়েস্ট হয়েছে, একটু পরে চেষ্টা করুন' },
});
app.use('/api', apiLimiter);
app.use(['/api/login', '/api/register', '/api/admin/login'], authLimiter);

// /healthz = সার্ভার চালু কি না;  /healthz?deep=1 = ডাটাবেসের সাথে সংযোগও পরীক্ষা করে
app.get('/healthz', async (req, res) => {
  const out = { ok: true, db: db.kind };
  if (req.query.deep) {
    try { await db.get('settings', 'main'); out.database = 'ok'; } catch (e) {
      out.ok = false; out.database = `${e.code || ''} ${String(e.message).slice(0, 250)}`.trim();
    }
  }
  res.json(out);
});

app.use('/api/admin', admin);
app.use('/api/agent', agent);
app.use('/api', api);
app.use('/api', (_req, res) => res.status(404).json({ ok: false, error: 'পাওয়া যায়নি' }));

// পাবলিক ফাইল (শুধু এই তালিকার ফাইলগুলোই ব্রাউজারে যায়, সার্ভারের কোড নয়)
const PUBLIC = {
  '/': 'index.html', '/index.html': 'index.html', '/admin': 'admin.html',
  '/manifest.json': 'manifest.json', '/sw.js': 'sw.js',
  '/icon-192.png': 'icon-192.png', '/icon-512.png': 'icon-512.png',
};
app.get(Object.keys(PUBLIC), (req, res) => {
  const f = PUBLIC[req.path];
  if (/\.(html|js)$/.test(f)) res.setHeader('Cache-Control', 'no-cache');
  res.sendFile(path.join(__dirname, f));
});

// এরর হ্যান্ডলার
// eslint-disable-next-line no-unused-vars
app.use((err, req, res, _next) => {
  if (err instanceof L.HttpError) return res.status(err.status).json({ ok: false, error: err.message });
  if (err.type === 'entity.parse.failed') return res.status(400).json({ ok: false, error: 'ভুল ডাটা পাঠানো হয়েছে' });
  console.error(`[${req.method} ${req.originalUrl}]`, err);
  // অ্যাডমিন রিকোয়েস্টে আসল কারণটাও দেখানো হয় (অ্যাডমিন ছাড়া কেউ এটা দেখে না)
  const detail = req.originalUrl.startsWith('/api/admin') ? `${err.code || ''} ${String(err.message).slice(0, 220)}`.trim() : undefined;
  // Firestore চালু/অনুমতি নেই — সবচেয়ে সাধারণ সেটআপ ভুল
  if (err.code === 5 || err.code === 7 || /NOT_FOUND|PERMISSION_DENIED|has not been used/i.test(String(err.message))) {
    return res.status(503).json({ ok: false, detail, error: 'ডাটাবেস চালু করা নেই। Firebase Console → Build → Firestore Database → Create database চাপুন।' });
  }
  res.status(500).json({ ok: false, detail, error: 'সার্ভারে সমস্যা হয়েছে, আবার চেষ্টা করুন' });
});

const PORT = process.env.PORT || 3000;
if (require.main === module) {
  app.listen(PORT, () => console.log(`✅ সার্ভার চালু: http://localhost:${PORT}  (ডাটাবেস: ${db.kind})`));
}
module.exports = app;
