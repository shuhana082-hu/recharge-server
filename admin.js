'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('./db');
const L = require('./lib');
const orders = require('./orders');
const push = require('./push');
const agent = require('./agent');

const router = express.Router();
const { HttpError, wrap } = L;

const ADMIN_USER = process.env.ADMIN_USER || 'admin';
let ADMIN_PASS = process.env.ADMIN_PASS;
if (!ADMIN_PASS) {
  if (L.IS_PROD) console.error('❌ ADMIN_PASS সেট করা নেই। অ্যাডমিন লগইন বন্ধ থাকবে।');
  else { ADMIN_PASS = 'admin123'; console.warn('⚠️  ডেভেলপমেন্ট মোড: অ্যাডমিন পাসওয়ার্ড admin123'); }
}

/* ---------- লগইন ---------- */
router.post('/login', wrap(async (req, res) => {
  if (!ADMIN_PASS) throw new HttpError(503, 'সার্ভারে ADMIN_PASS সেট করা নেই');
  const u = L.str(req.body.username, 60);
  const p = typeof req.body.password === 'string' ? req.body.password : '';
  const ok = L.safeEqual(u, ADMIN_USER) & L.safeEqual(p, ADMIN_PASS); // eslint-disable-line no-bitwise
  if (!ok) throw new HttpError(401, 'ইউজারনেম বা পাসওয়ার্ড ভুল');
  res.json({ ok: true, token: L.signAdmin() });
}));

router.use(L.requireAdmin);

const stripUser = (u) => { const { passHash, ...rest } = u; return { ...rest, phone: u.id }; };

/* ---------- ড্যাশবোর্ড ---------- */
router.get('/stats', wrap(async (_req, res) => {
  // কম ডাটাবেস-রিড লাগে এমনভাবে: ৪টা কাউন্ট + আজকের হিসাবের ১টা ডক
  const [users, pendingOrders, processingOrders, pendingDeposits, day, agentOnline, cfg] = await Promise.all([
    db.count('users'), db.count('orders', ['status', 'pending']),
    db.count('orders', ['status', 'processing']), db.count('deposits', ['status', 'pending']),
    db.get('stats', L.statsId()), agent.isOnline(), L.getSettings(),
  ]);
  res.json({
    ok: true,
    stats: {
      users, pendingOrders, processingOrders, pendingDeposits,
      agentEnabled: !!cfg.agent.enabled, agentOnline,
      todayOrders: (day && day.orders) || 0, todayCompleted: (day && day.completed) || 0,
      todayCompletedAmount: (day && day.completedAmount) || 0,
    },
  });
}));

/* ---------- অর্ডার ---------- */
router.get('/orders', wrap(async (req, res) => {
  const status = L.str(req.query.status, 12);
  const limit = Math.min(Math.max(L.int(req.query.limit) || 100, 1), 300);
  const list = await db.list('orders', { where: status ? ['status', status] : undefined, limit });
  res.json({ ok: true, orders: list });
}));
router.post('/orders/:id/processing', wrap(async (req, res) => {
  res.json({ ok: true, order: await orders.markProcessing(req.params.id, 'admin') });
}));
router.post('/orders/:id/complete', wrap(async (req, res) => {
  res.json({ ok: true, order: await orders.markDone(req.params.id, L.str(req.body.note, 200), 'admin') });
}));
router.post('/orders/:id/fail', wrap(async (req, res) => {
  res.json({ ok: true, order: await orders.markFailed(req.params.id, L.str(req.body.note, 200), 'admin') });
}));

/* ---------- ডিপোজিট ---------- */
router.get('/deposits', wrap(async (req, res) => {
  const status = L.str(req.query.status, 12);
  const limit = Math.min(Math.max(L.int(req.query.limit) || 100, 1), 300);
  const list = await db.list('deposits', { where: status ? ['status', status] : undefined, limit });
  res.json({ ok: true, deposits: list });
}));

router.post('/deposits/:id/approve', wrap(async (req, res) => {
  const out = await db.tx(async (t) => {
    const d = await t.get('deposits', req.params.id);
    if (!d) throw new HttpError(404, 'রিকোয়েস্ট পাওয়া যায়নি');
    if (d.status !== 'pending') throw new HttpError(409, 'এই রিকোয়েস্ট আগেই নিষ্পত্তি হয়েছে');
    const u = await t.get('users', d.uid);
    if (!u) throw new HttpError(404, 'ইউজার পাওয়া যায়নি');
    const nb = u.balance + d.amount;
    t.update('users', u.id, { balance: nb, lastNotifAt: L.now() });
    t.update('deposits', d.id, { status: 'approved', updatedAt: L.now(), note: L.str(req.body.note, 200) });
    const [lid, ldoc] = L.ledgerDoc(u.id, 'deposit', d.amount, nb, d.id, `ব্যালেন্স যোগ (${d.method}) TrxID ${d.trxId}`);
    t.set('ledger', lid, ldoc);
    const [nid, ndoc] = L.notifDoc(u.id, 'ব্যালেন্স যোগ হয়েছে ✓', `৳${d.amount} আপনার ব্যালেন্সে যোগ হয়েছে। নতুন ব্যালেন্স ৳${nb}।`, 'deposit', d.id);
    t.set('notifications', nid, ndoc);
    return { ...d, status: 'approved', _n: ndoc };
  });
  push.safe(push.sendToUser(out.uid, out._n.title, out._n.body, { type: 'deposit', id: out.id }));
  delete out._n;
  res.json({ ok: true, deposit: out });
}));

router.post('/deposits/:id/reject', wrap(async (req, res) => {
  const out = await db.tx(async (t) => {
    const d = await t.get('deposits', req.params.id);
    if (!d) throw new HttpError(404, 'রিকোয়েস্ট পাওয়া যায়নি');
    if (d.status !== 'pending') throw new HttpError(409, 'এই রিকোয়েস্ট আগেই নিষ্পত্তি হয়েছে');
    const note = L.str(req.body.note, 200) || 'পেমেন্ট যাচাই করা যায়নি';
    const ru = await t.get('users', d.uid);
    t.update('deposits', d.id, { status: 'rejected', updatedAt: L.now(), note });
    if (ru) t.update('users', ru.id, { lastNotifAt: L.now() });
    const [nid, ndoc] = L.notifDoc(d.uid, 'ডিপোজিট বাতিল হয়েছে', `৳${d.amount} (TrxID ${d.trxId}) — ${note}`, 'deposit', d.id);
    t.set('notifications', nid, ndoc);
    return { ...d, status: 'rejected', note, _n: ndoc };
  });
  push.safe(push.sendToUser(out.uid, out._n.title, out._n.body, { type: 'deposit', id: out.id }));
  delete out._n;
  res.json({ ok: true, deposit: out });
}));

/* ---------- ইউজার ---------- */
router.get('/users', wrap(async (req, res) => {
  const q = L.str(req.query.q, 40).toLowerCase();
  if (L.isPhone(q)) {
    const u = await db.get('users', q);
    return res.json({ ok: true, users: u ? [stripUser(u)] : [] });
  }
  const list = await db.list('users', { orderBy: 'createdAt', limit: 300 });
  const users = list
    .filter((u) => !q || u.id.includes(q) || (u.name || '').toLowerCase().includes(q))
    .map(stripUser);
  res.json({ ok: true, users });
}));

router.post('/users/:phone/balance', wrap(async (req, res) => {
  const amount = L.int(req.body.amount);
  if (!amount) throw new HttpError(400, 'পরিমাণ দিন (যোগ করতে ধনাত্মক, কাটতে ঋণাত্মক সংখ্যা)');
  if (Math.abs(amount) > 1000000) throw new HttpError(400, 'পরিমাণ অনেক বেশি');
  const note = L.str(req.body.note, 120) || 'অ্যাডমিন অ্যাডজাস্টমেন্ট';
  const nb = await db.tx(async (t) => {
    const u = await t.get('users', req.params.phone);
    if (!u) throw new HttpError(404, 'ইউজার পাওয়া যায়নি');
    const next = u.balance + amount;
    if (next < 0) throw new HttpError(400, 'ব্যালেন্স ঋণাত্মক হয়ে যাবে');
    t.update('users', u.id, { balance: next });
    const [lid, ldoc] = L.ledgerDoc(u.id, 'adjust', amount, next, null, note);
    t.set('ledger', lid, ldoc);
    return next;
  });
  res.json({ ok: true, balance: nb });
}));

router.post('/users/:phone/block', wrap(async (req, res) => {
  const u = await db.get('users', req.params.phone);
  if (!u) throw new HttpError(404, 'ইউজার পাওয়া যায়নি');
  const blocked = !!req.body.blocked;
  await db.update('users', u.id, { status: blocked ? 'blocked' : 'active' });
  res.json({ ok: true, status: blocked ? 'blocked' : 'active' });
}));

router.post('/users/:phone/password', wrap(async (req, res) => {
  const p = typeof req.body.password === 'string' ? req.body.password : '';
  if (p.length < 6 || p.length > 64) throw new HttpError(400, 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের দিন');
  const u = await db.get('users', req.params.phone);
  if (!u) throw new HttpError(404, 'ইউজার পাওয়া যায়নি');
  await db.update('users', u.id, { passHash: await bcrypt.hash(p, 10) });
  res.json({ ok: true });
}));

router.get('/users/:phone/ledger', wrap(async (req, res) => {
  const items = await db.list('ledger', { where: ['uid', req.params.phone], limit: 100 });
  res.json({ ok: true, items });
}));

/* ---------- অফার ---------- */
function cleanOffer(b) {
  const operator = L.str(b.operator, 10);
  if (!L.OPERATORS[operator]) throw new HttpError(400, 'অপারেটর ঠিক নয়');
  const title = L.str(b.title, 80);
  if (title.length < 2) throw new HttpError(400, 'অফারের নাম দিন');
  const price = L.int(b.price);
  if (!(price > 0 && price <= 100000)) throw new HttpError(400, 'দাম সঠিক দিন');
  const categories = ['internet', 'minute', 'combo', 'sms', 'other'];
  const category = categories.includes(b.category) ? b.category : 'other';
  const sort = Number.isInteger(L.int(b.sort)) ? L.int(b.sort) : 0;
  return {
    operator, title, price, category, sort,
    ussd: L.cleanUssd(b.ussd),
    validity: L.str(b.validity, 40), description: L.str(b.description, 300),
    active: b.active !== false,
  };
}
router.get('/offers', wrap(async (_req, res) => {
  const offers = await db.list('offers', { limit: 500 });
  offers.sort((a, b) => a.operator.localeCompare(b.operator) || (a.sort || 0) - (b.sort || 0) || a.price - b.price);
  res.json({ ok: true, offers });
}));
router.post('/offers', wrap(async (req, res) => {
  const id = L.genId();
  const o = { ...cleanOffer(req.body), createdAt: L.now() };
  await db.set('offers', id, o);
  res.json({ ok: true, offer: { id, ...o } });
}));
router.put('/offers/:id', wrap(async (req, res) => {
  const cur = await db.get('offers', req.params.id);
  if (!cur) throw new HttpError(404, 'অফার পাওয়া যায়নি');
  const patch = cleanOffer(req.body);
  await db.update('offers', cur.id, patch);
  res.json({ ok: true, offer: { ...cur, ...patch } });
}));
router.delete('/offers/:id', wrap(async (req, res) => {
  await db.delete('offers', req.params.id);
  res.json({ ok: true });
}));

/* ---------- ঘোষণা (সবাইকে নোটিফিকেশন) ---------- */
router.get('/broadcasts', wrap(async (_req, res) => {
  res.json({ ok: true, items: await db.list('broadcasts', { limit: 30 }) });
}));
router.post('/broadcasts', wrap(async (req, res) => {
  const title = L.str(req.body.title, 60), body = L.str(req.body.body, 200);
  if (title.length < 2 || body.length < 2) throw new HttpError(400, 'শিরোনাম ও বার্তা দিন');
  const id = L.genId();
  await db.set('broadcasts', id, { title, body, createdAt: L.now() });
  await db.set('meta', 'broadcast', { lastAt: L.now() });
  L.clearBroadcastCache();
  push.safe(push.broadcast(title, body));
  res.json({ ok: true, id });
}));

/* ---------- সেটিংস ---------- */
router.get('/settings', wrap(async (_req, res) => {
  res.json({ ok: true, settings: await L.getSettings(true) });
}));
router.put('/settings', wrap(async (req, res) => {
  const b = req.body || {};
  const cur = await L.getSettings(true);
  const next = { ...cur, payments: { ...cur.payments } };
  for (const k of ['appName', 'notice', 'supportPhone', 'supportWhatsapp', 'supportTelegram']) {
    if (typeof b[k] === 'string') next[k] = L.str(b[k], k === 'notice' ? 300 : 80);
  }
  for (const k of ['minDeposit', 'maxDeposit', 'rechargeMin', 'rechargeMax']) {
    if (b[k] !== undefined) {
      const n = L.int(b[k]);
      if (!(n > 0 && n <= 1000000)) throw new HttpError(400, `${k} সঠিক সংখ্যা দিন`);
      next[k] = n;
    }
  }
  if (next.minDeposit > next.maxDeposit || next.rechargeMin > next.rechargeMax) {
    throw new HttpError(400, 'সর্বনিম্ন পরিমাণ সর্বোচ্চের চেয়ে বেশি হতে পারে না');
  }
  if (b.agent && typeof b.agent === 'object') {
    const a = b.agent, ag = { ...cur.agent, templates: { ...cur.agent.templates } };
    if (typeof a.enabled === 'boolean') ag.enabled = a.enabled;
    if (a.pollSec !== undefined) {
      const n = L.int(a.pollSec);
      if (!(n >= 5 && n <= 60)) throw new HttpError(400, 'চেক করার সময় ৫ থেকে ৬০ সেকেন্ডের মধ্যে দিন');
      ag.pollSec = n;
    }
    if (a.templates && typeof a.templates === 'object') {
      for (const op of Object.keys(L.OPERATORS)) {
        const t = a.templates[op];
        if (!t) continue;
        ag.templates[op] = { prepaid: L.cleanUssd(t.prepaid), postpaid: L.cleanUssd(t.postpaid) };
      }
    }
    const words = (v) => (Array.isArray(v) ? v : []).map((w) => L.str(w, 40).toLowerCase()).filter(Boolean).slice(0, 15);
    if (a.successWords !== undefined) ag.successWords = words(a.successWords);
    if (a.failWords !== undefined) ag.failWords = words(a.failWords);
    next.agent = ag;
  }
  for (const k of ['orderingEnabled', 'registrationOpen', 'maintenance']) {
    if (typeof b[k] === 'boolean') next[k] = b[k];
  }
  if (b.payments && typeof b.payments === 'object') {
    for (const m of ['bkash', 'nagad', 'rocket', 'upay']) {
      const p = b.payments[m];
      if (!p) continue;
      const number = L.str(p.number, 11);
      if (number && !L.isPhone(number)) throw new HttpError(400, `${m} নম্বরটি সঠিক নয়`);
      next.payments[m] = {
        enabled: !!p.enabled, number,
        kind: ['Personal', 'Agent', 'Merchant'].includes(p.kind) ? p.kind : 'Personal',
      };
    }
  }
  await db.set('settings', 'main', next);
  L.clearSettingsCache();
  res.json({ ok: true, settings: next });
}));

module.exports = router;
