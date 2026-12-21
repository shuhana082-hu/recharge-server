'use strict';
const db = require('./db');
const L = require('./lib');
const push = require('./push');

const OPEN = ['pending', 'processing'];

async function transition(id, status, note, by) {
  const { order, msg } = await db.tx(async (t) => {
    // --- আগে সব পড়া ---
    const o = await t.get('orders', id);
    if (!o) throw new L.HttpError(404, 'অর্ডার পাওয়া যায়নি');
    if (!OPEN.includes(o.status)) throw new L.HttpError(409, 'এই অর্ডার আগেই শেষ হয়েছে (' + o.status + ')');
    if (status === 'processing' && o.status === 'processing') throw new L.HttpError(409, 'আগেই প্রসেসিংয়ে আছে');
    const u = await t.get('users', o.uid);
    if (!u) throw new L.HttpError(404, 'ইউজার পাওয়া যায়নি');
    const sid = L.statsId();
    const st = status === 'completed' ? await t.get('stats', sid) : null;

    // --- তারপর লেখা ---
    const patch = { status, updatedAt: L.now(), handledBy: by || 'system' };
    if (note) patch.note = note;
    t.update('orders', id, patch);

    let msg = null;
    const userPatch = {};
    if (status === 'completed') {
      msg = ['রিচার্জ সফল ✓', `${o.number} নম্বরে ${o.title} (৳${o.amount}) সম্পন্ন হয়েছে।`];
      const { id: _i, ...base } = st || {};
      t.set('stats', sid, { ...base, completed: (base.completed || 0) + 1, completedAmount: (base.completedAmount || 0) + o.amount });
    } else if (status === 'failed') {
      msg = ['অর্ডার সম্পন্ন হয়নি', `${o.number} — ${note || 'রিচার্জ করা সম্ভব হয়নি'}। ৳${o.amount} আপনার ব্যালেন্সে ফেরত দেওয়া হয়েছে।`];
      // ব্যর্থ হলে টাকা ফেরত (একই ট্রানজ্যাকশনে)
      userPatch.balance = u.balance + o.amount;
      const [lid, ldoc] = L.ledgerDoc(u.id, 'refund', o.amount, userPatch.balance, id, 'রিফান্ড: ' + o.title);
      t.set('ledger', lid, ldoc);
    }
    if (msg) {
      const [nid, ndoc] = L.notifDoc(o.uid, msg[0], msg[1], 'order', id);
      t.set('notifications', nid, ndoc);
      userPatch.lastNotifAt = L.now();
    }
    if (Object.keys(userPatch).length) t.update('users', u.id, userPatch);
    return { order: { ...o, ...patch }, msg };
  });
  if (msg) push.safe(push.sendToUser(order.uid, msg[0], msg[1], { type: 'order', id }));
  return order;
}

const markProcessing = (id, by) => transition(id, 'processing', '', by);
const markDone = (id, note, by) => transition(id, 'completed', note || '', by);
const markFailed = (id, note, by) => transition(id, 'failed', note || 'রিচার্জ করা সম্ভব হয়নি', by);

module.exports = { markProcessing, markDone, markFailed };
