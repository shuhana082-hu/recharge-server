'use strict';
const express = require('express');
const bcrypt = require('bcryptjs');
const db = require('./db');
const L = require('./lib');
const provider = require('./provider');
const push = require('./push');

const router = express.Router();
const { HttpError, wrap } = L;

const DUMMY_HASH = bcrypt.hashSync('dummy-password-for-timing', 10);

/* ---------- সেটিংস (সবার জন্য) ---------- */
router.get('/settings', wrap(async (_req, res) => {
  const { agent: _hidden, ...pub } = await L.getSettings(); // অটো রিচার্জের কোড সবাইকে দেখানো হয় না
  res.json({ ok: true, settings: pub, operators: L.OPERATORS });
}));

/* ---------- রেজিস্ট্রেশন / লগইন ---------- */
router.post('/register', wrap(async (req, res) => {
  const s = await L.getSettings();
  if (!s.registrationOpen) throw new HttpError(403, 'নতুন রেজিস্ট্রেশন এখন বন্ধ আছে');
  const name = L.str(req.body.name, 40);
  const phone = L.str(req.body.phone, 11);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  if (name.length < 2) throw new HttpError(400, 'নাম কমপক্ষে ২ অক্ষরের দিন');
  if (!L.isPhone(phone)) throw new HttpError(400, 'সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন (যেমন 01712345678)');
  if (password.length < 6 || password.length > 64) throw new HttpError(400, 'পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের হতে হবে');

  const user = {
    name, passHash: await bcrypt.hash(password, 10),
    balance: 0, status: 'active', createdAt: L.now(),
  };
  try { await db.create('users', phone, user); } catch (e) {
    if (e.exists) throw new HttpError(409, 'এই নম্বর দিয়ে আগেই অ্যাকাউন্ট খোলা আছে। লগইন করুন।');
    throw e;
  }
  res.json({ ok: true, token: L.signUser(phone), user: await L.userView({ id: phone, ...user }) });
}));

router.post('/login', wrap(async (req, res) => {
  const phone = L.str(req.body.phone, 11);
  const password = typeof req.body.password === 'string' ? req.body.password : '';
  const u = L.isPhone(phone) ? await db.get('users', phone) : null;
  const okPass = await bcrypt.compare(password, u ? u.passHash : DUMMY_HASH);
  if (!u || !okPass) throw new HttpError(401, 'মোবাইল নম্বর বা পাসওয়ার্ড ভুল');
  if (u.status === 'blocked') throw new HttpError(403, 'আপনার অ্যাকাউন্ট বন্ধ করা হয়েছে। সাপোর্টে যোগাযোগ করুন।');
  res.json({ ok: true, token: L.signUser(phone), user: await L.userView(u) });
}));

/* ---------- প্রোফাইল ---------- */
router.get('/me', L.requireUser, wrap(async (req, res) => res.json({ ok: true, user: await L.userView(req.user) })));

router.post('/me/password', L.requireUser, wrap(async (req, res) => {
  const oldPassword = typeof req.body.oldPassword === 'string' ? req.body.oldPassword : '';
  const newPassword = typeof req.body.newPassword === 'string' ? req.body.newPassword : '';
  if (newPassword.length < 6 || newPassword.length > 64) throw new HttpError(400, 'নতুন পাসওয়ার্ড কমপক্ষে ৬ অক্ষরের দিন');
  if (!(await bcrypt.compare(oldPassword, req.user.passHash))) throw new HttpError(400, 'পুরনো পাসওয়ার্ড ভুল');
  await db.update('users', req.user.id, { passHash: await bcrypt.hash(newPassword, 10) });
  res.json({ ok: true });
}));

/* ---------- অফার ---------- */
router.get('/offers', wrap(async (req, res) => {
  const op = L.str(req.query.operator, 10);
  const rows = await db.list('offers', op ? { where: ['operator', op], limit: 300 } : { limit: 500 });
  const offers = rows
    .filter((o) => o.active !== false)
    .sort((a, b) => (a.sort || 0) - (b.sort || 0) || a.price - b.price);
  res.json({ ok: true, offers });
}));

/* ---------- অর্ডার (রিচার্জ / অফার) ---------- */
router.post('/orders', L.requireUser, wrap(async (req, res) => {
  const s = await L.getSettings();
  if (s.maintenance) throw new HttpError(503, 'সার্ভিস সাময়িক বন্ধ আছে, একটু পরে চেষ্টা করুন');
  if (!s.orderingEnabled) throw new HttpError(503, 'অর্ডার নেওয়া এখন বন্ধ আছে');

  const type = req.body.type;
  const number = L.str(req.body.number, 11);
  if (type !== 'recharge' && type !== 'offer') throw new HttpError(400, 'অর্ডারের ধরন ঠিক নয়');
  if (!L.isPhone(number)) throw new HttpError(400, 'সঠিক ১১ ডিজিটের মোবাইল নম্বর দিন');
  const operator = L.detectOperator(number);
  if (!operator) throw new HttpError(400, 'এই নম্বরের অপারেটর চেনা যায়নি');

  let amount, title, offerId = null, simType = null;
  if (type === 'recharge') {
    amount = L.int(req.body.amount);
    if (!(amount >= s.rechargeMin && amount <= s.rechargeMax)) {
      throw new HttpError(400, `রিচার্জের পরিমাণ ৳${s.rechargeMin} থেকে ৳${s.rechargeMax} এর মধ্যে হতে হবে`);
    }
    simType = req.body.simType === 'postpaid' ? 'postpaid' : 'prepaid';
    title = `${L.OPERATORS[operator].name} ${simType === 'postpaid' ? 'পোস্টপেইড' : 'প্রিপেইড'} রিচার্জ`;
  } else {
    offerId = L.str(req.body.offerId, 60);
    const offer = offerId ? await db.get('offers', offerId) : null;
    if (!offer || offer.active === false) throw new HttpError(404, 'অফারটি আর পাওয়া যাচ্ছে না');
    if (offer.operator !== operator) throw new HttpError(400, `এই অফারটি শুধু ${L.OPERATORS[offer.operator]?.name || offer.operator} নম্বরের জন্য`);
    amount = offer.price;
    title = offer.title;
  }

  // একই অর্ডার ভুলে দুবার চাপলে আটকানো
  const recent = await db.list('orders', { where: ['uid', req.user.id], limit: 5 });
  const dup = recent.find((o) => o.number === number && o.amount === amount && o.type === type &&
    o.status !== 'failed' && L.now() - o.createdAt < 60000 && (type === 'recharge' || o.offerId === offerId));
  if (dup) throw new HttpError(429, 'এই অর্ডারটি এইমাত্র দেওয়া হয়েছে। হিস্ট্রিতে দেখুন।');

  const id = L.genId();
  const order = {
    uid: req.user.id, userName: req.user.name, type, operator, number, simType,
    amount, offerId, title, status: 'pending', note: '', createdAt: L.now(), updatedAt: L.now(),
  };
  order.no = L.shortNo(id);

  const newBalance = await db.tx(async (t) => {
    const u = await t.get('users', req.user.id);
    const sid = L.statsId();
    const st = await t.get('stats', sid);
    if (!u || u.status === 'blocked') throw new HttpError(403, 'অ্যাকাউন্ট বন্ধ আছে');
    if (u.balance < amount) throw new HttpError(402, `ব্যালেন্স যথেষ্ট নয়। দরকার ৳${amount}, আছে ৳${u.balance}`);
    const nb = u.balance - amount;
    t.update('users', u.id, { balance: nb });
    t.set('orders', id, order);
    const { id: _i, ...sbase } = st || {};
    t.set('stats', sid, { ...sbase, orders: (sbase.orders || 0) + 1 });
    const [lid, ldoc] = L.ledgerDoc(u.id, 'order', -amount, nb, id, title);
    t.set('ledger', lid, ldoc);
    return nb;
  });

  push.safe(push.notifyAdmin(`🆕 নতুন অর্ডার #${order.no}\n${L.OPERATORS[operator].name} ${number}\n${title}\n৳${amount} — ${req.user.name}`));

  // অটো প্রোভাইডার থাকলে এখানেই পাঠানো হয় (না থাকলে ম্যানুয়াল)
  provider.dispatch({ id, ...order }).catch((e) => console.error('provider error:', e.message));

  res.json({ ok: true, order: { id, ...order }, balance: newBalance });
}));

router.get('/orders', L.requireUser, wrap(async (req, res) => {
  const limit = Math.min(Math.max(L.int(req.query.limit) || 30, 1), 100);
  const orders = await db.list('orders', { where: ['uid', req.user.id], limit });
  res.json({ ok: true, orders });
}));

/* ---------- ব্যালেন্স যোগ (ডিপোজিট রিকোয়েস্ট) ---------- */
router.post('/deposits', L.requireUser, wrap(async (req, res) => {
  const s = await L.getSettings();
  const method = L.str(req.body.method, 10);
  const pay = s.payments[method];
  if (!pay || !pay.enabled || !pay.number) throw new HttpError(400, 'এই পেমেন্ট মাধ্যম এখন চালু নেই');
  const amount = L.int(req.body.amount);
  if (!(amount >= s.minDeposit && amount <= s.maxDeposit)) {
    throw new HttpError(400, `পরিমাণ ৳${s.minDeposit} থেকে ৳${s.maxDeposit} এর মধ্যে হতে হবে`);
  }
  const sender = L.str(req.body.senderNumber, 11);
  if (!L.isPhone(sender)) throw new HttpError(400, 'যে নম্বর থেকে টাকা পাঠিয়েছেন সেটি সঠিকভাবে দিন');
  const trxId = L.str(req.body.trxId, 20).toUpperCase();
  if (!/^[A-Z0-9]{6,20}$/.test(trxId)) throw new HttpError(400, 'TrxID সঠিকভাবে দিন (ইংরেজি অক্ষর ও সংখ্যা)');

  const mine = await db.list('deposits', { where: ['uid', req.user.id], limit: 20 });
  if (mine.filter((d) => d.status === 'pending').length >= 5) {
    throw new HttpError(429, 'আপনার ৫টি রিকোয়েস্ট এখনো অপেক্ষমান। অ্যাপ্রুভ হওয়া পর্যন্ত অপেক্ষা করুন।');
  }

  const depId = L.genId();
  const dep = {
    uid: req.user.id, userName: req.user.name, method, amount, senderNumber: sender, trxId,
    status: 'pending', note: '', createdAt: L.now(), updatedAt: L.now(),
  };
  try {
    // TrxID একবারই ব্যবহার করা যাবে: 'depositTrx' এ একই TrxID দুবার বানানো যায় না
    await db.tx(async (t) => {
      t.create('depositTrx', trxId, { depId, uid: req.user.id, createdAt: L.now() });
      t.set('deposits', depId, dep);
    });
  } catch (e) {
    if (e.exists) throw new HttpError(409, 'এই TrxID আগেই জমা দেওয়া হয়েছে');
    throw e;
  }
  push.safe(push.notifyAdmin(`💰 নতুন ডিপোজিট রিকোয়েস্ট\n৳${amount} (${method})\nTrxID: ${trxId}\nপ্রেরক: ${sender} — ${req.user.name}`));
  res.json({ ok: true, deposit: { id: depId, ...dep } });
}));

router.get('/deposits', L.requireUser, wrap(async (req, res) => {
  const deposits = await db.list('deposits', { where: ['uid', req.user.id], limit: 50 });
  res.json({ ok: true, deposits });
}));

/* ---------- লেনদেনের হিসাব ---------- */
router.get('/transactions', L.requireUser, wrap(async (req, res) => {
  const items = await db.list('ledger', { where: ['uid', req.user.id], limit: 100 });
  res.json({ ok: true, items });
}));

/* ---------- নোটিফিকেশন ---------- */
router.get('/notifications', L.requireUser, wrap(async (req, res) => {
  const [mine, bc] = await Promise.all([
    db.list('notifications', { where: ['uid', req.user.id], limit: 50 }),
    db.list('broadcasts', { limit: 20 }),
  ]);
  const seen = req.user.notifSeenAt || req.user.createdAt || 0;
  const items = [
    ...mine.map(({ id, title, body, type, ref, createdAt }) => ({ id, title, body, type, ref, createdAt })),
    ...bc.map(({ id, title, body, createdAt }) => ({ id: 'b' + id, title, body, type: 'broadcast', createdAt })),
  ].sort((x, y) => y.createdAt - x.createdAt).slice(0, 60);
  res.json({ ok: true, items, unread: items.filter((i) => i.createdAt > seen).length, seenAt: seen });
}));

router.post('/notifications/read', L.requireUser, wrap(async (req, res) => {
  await db.update('users', req.user.id, { notifSeenAt: L.now() });
  res.json({ ok: true });
}));

// অ্যাপ ফোনের পুশ টোকেন জমা দেয় / লগআউটে মুছে দেয়
router.post('/me/push-token', L.requireUser, wrap(async (req, res) => {
  const token = L.str(req.body.token, 4096);
  if (token.length < 20) throw new HttpError(400, 'টোকেন ঠিক নয়');
  await push.registerToken(req.user.id, token);
  res.json({ ok: true });
}));
router.delete('/me/push-token', L.requireUser, wrap(async (req, res) => {
  const token = L.str(req.body.token, 4096);
  if (token.length >= 20) await push.removeToken(req.user.id, token);
  res.json({ ok: true });
}));

module.exports = router;
