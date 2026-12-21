'use strict';
/**
 * অটো-রিচার্জ এজেন্টের API  (/api/agent/...)
 *
 * এজেন্ট = আপনার নিজের ফোনের অ্যাপ (রিটেইলার সিমসহ)। সে সার্ভার থেকে অর্ডার নিয়ে নিজে USSD চালিয়ে রিচার্জ করে।
 *  - শুধু AGENT_KEY জানা অ্যাপই ঢুকতে পারে।
 *  - রিটেইলার PIN কখনো সার্ভারে আসে না, ফোনেই থাকে ({pin} জায়গাটা ফোন নিজে বসায়)।
 *  - উত্তর পরিষ্কার না হলে অর্ডার "যাচাই দরকার" হয়ে থাকে, নিজে থেকে রিফান্ড হয় না (দুবার রিচার্জ ঠেকাতে)।
 */
const express = require('express');
const db = require('./db');
const L = require('./lib');
const orders = require('./orders');
const push = require('./push');

const router = express.Router();
const { HttpError, wrap } = L;
const AGENT_KEY = process.env.AGENT_KEY;

router.use((req, _res, next) => {
  if (!AGENT_KEY) return next(new HttpError(503, 'সার্ভারে AGENT_KEY সেট করা নেই'));
  const k = typeof req.headers['x-agent-key'] === 'string' ? req.headers['x-agent-key'] : '';
  if (!L.safeEqual(k, AGENT_KEY)) return next(new HttpError(401, 'ভুল এজেন্ট কী'));
  next();
});

// এজেন্ট অনলাইন কি না (ডাটাবেসে লেখা কমাতে ৬০ সেকেন্ডে একবার)
let seenMem = 0, seenDb = 0;
function touch() {
  seenMem = Date.now();
  if (Date.now() - seenDb > 60000) { seenDb = Date.now(); db.set('meta', 'agent', { lastSeen: seenMem }).catch(() => {}); }
}
async function isOnline() {
  let t = seenMem;
  if (!t) { const m = await db.get('meta', 'agent'); t = (m && m.lastSeen) || 0; }
  return Date.now() - t < 120000;
}

const fill = (tpl, o) => tpl
  .replace(/\{number\}/g, o.number).replace(/\{number10\}/g, o.number.slice(1))
  .replace(/\{number88\}/g, '88' + o.number).replace(/\{amount\}/g, String(o.amount));
// {pin} ইচ্ছে করেই বাকি রাখা হয়, ফোন নিজে বসাবে

function templateFor(s, o, offer) {
  if (o.type === 'offer') return (offer && offer.ussd) || '';
  const t = (s.agent.templates && s.agent.templates[o.operator]) || {};
  return (o.simType === 'postpaid' ? t.postpaid : t.prepaid) || '';
}

/* কনফিগ + হার্টবিট */
router.get('/config', wrap(async (_req, res) => {
  const s = await L.getSettings();
  touch();
  res.json({ ok: true, enabled: !!s.agent.enabled, pollSec: s.agent.pollSec, successWords: s.agent.successWords, failWords: s.agent.failWords });
}));

/* একটা অর্ডার তুলে নেওয়া (একই অর্ডার দুজন নিতে পারে না) */
router.post('/claim', wrap(async (req, res) => {
  const s = await L.getSettings();
  touch();
  if (!s.agent.enabled) return res.json({ ok: true, order: null });
  const op = L.str(req.body.operator, 10);
  if (!L.OPERATORS[op]) throw new HttpError(400, 'অপারেটর ঠিক নয়');

  const rows = await db.list('orders', { where: ['status', 'pending'], limit: 30 });
  const cands = rows.filter((o) => o.operator === op).reverse(); // পুরনোটা আগে
  for (const o of cands) {
    const offer = o.type === 'offer' && o.offerId ? await db.get('offers', o.offerId) : null;
    const tpl = templateFor(s, o, offer);
    if (!tpl) continue; // অটোর কোড নেই → ম্যানুয়ালের জন্য থাকুক
    let claimed = false;
    await db.tx(async (t) => {
      const cur = await t.get('orders', o.id);
      if (!cur || cur.status !== 'pending') return;
      t.update('orders', o.id, { status: 'processing', claimedBy: 'agent', claimedAt: L.now(), updatedAt: L.now() });
      claimed = true;
    });
    if (claimed) {
      return res.json({ ok: true, order: { id: o.id, no: o.no, number: o.number, amount: o.amount, operator: o.operator, ussd: fill(tpl, o) } });
    }
  }
  res.json({ ok: true, order: null });
}));

/* ফলাফল জানানো */
router.post('/report', wrap(async (req, res) => {
  const id = L.str(req.body.orderId, 60);
  const result = req.body.result;
  const text = L.str(req.body.response, 300);
  const o = await db.get('orders', id);
  if (!o) throw new HttpError(404, 'অর্ডার পাওয়া যায়নি');
  if (o.status !== 'processing' || o.claimedBy !== 'agent') throw new HttpError(409, 'এই অর্ডার এজেন্টের হাতে নেই বা আগেই শেষ হয়েছে');

  if (result === 'success') {
    await db.update('orders', id, { agentResponse: text });
    await orders.markDone(id, 'অটো রিচার্জ সফল', 'agent');
  } else if (result === 'failed') {
    await db.update('orders', id, { agentResponse: text });
    await orders.markFailed(id, 'রিচার্জ করা সম্ভব হয়নি', 'agent');
  } else {
    // পরিষ্কার না হলে রিফান্ড/সফল কিছুই নয়: অ্যাডমিন যাচাই করে ঠিক করবে
    await db.update('orders', id, { needsReview: true, agentResponse: text, note: 'যাচাই চলছে', updatedAt: L.now() });
    push.safe(push.notifyAdmin(`⚠️ অর্ডার #${o.no} যাচাই দরকার\n${o.number} — ৳${o.amount}\nফোনের উত্তর: ${text || '(কিছু আসেনি)'}\nঅ্যাডমিন প্যানেলে "প্রসেসিং" থেকে সফল/ব্যর্থ ঠিক করুন।`));
  }
  res.json({ ok: true });
}));

router.isOnline = isOnline;
module.exports = router;
