'use strict';
/**
 * নোটিফিকেশন
 *  1) ইউজারের ফোনে পুশ (Firebase Cloud Messaging) – অর্ডার সফল/ব্যর্থ, ডিপোজিট অ্যাপ্রুভ/বাতিল, ঘোষণা
 *  2) অ্যাডমিনের টেলিগ্রামে মেসেজ – নতুন অর্ডার/ডিপোজিট এলেই (ঐচ্ছিক, TELEGRAM_BOT_TOKEN + TELEGRAM_CHAT_ID দিলে চালু)
 * কোনোটা সেট করা না থাকলে চুপচাপ বাদ যায়, সার্ভারের কাজ আটকায় না।
 */
const crypto = require('crypto');
const db = require('./db');

let messaging = null;
function getMessaging() {
  if (db.kind !== 'firestore') return null;
  if (!messaging) messaging = require('firebase-admin').messaging();
  return messaging;
}
const tokenId = (t) => crypto.createHash('sha1').update(t).digest('hex');
const CHANNEL = 'orders';

async function registerToken(uid, token) {
  await db.set('pushTokens', tokenId(token), { uid, token, updatedAt: Date.now() });
}
async function removeToken(uid, token) {
  const cur = await db.get('pushTokens', tokenId(token));
  if (cur && cur.uid === uid) await db.delete('pushTokens', tokenId(token));
}

async function sendToUser(uid, title, body, data = {}) {
  const m = getMessaging();
  if (!m) return;
  const rows = await db.list('pushTokens', { where: ['uid', uid], limit: 10 });
  if (!rows.length) return;
  const strData = {};
  for (const [k, v] of Object.entries(data)) strData[k] = String(v);
  const res = await m.sendEachForMulticast({
    tokens: rows.map((r) => r.token),
    notification: { title, body },
    data: strData,
    android: { priority: 'high', notification: { channelId: CHANNEL, sound: 'default' } },
  });
  // মৃত টোকেন মুছে ফেলা
  await Promise.all(res.responses.map(async (r, i) => {
    const c = r.error && r.error.code;
    if (!r.success && (c === 'messaging/registration-token-not-registered' || c === 'messaging/invalid-registration-token')) {
      await db.delete('pushTokens', rows[i].id).catch(() => {});
    }
  }));
}

async function broadcast(title, body) {
  const m = getMessaging();
  if (!m) return;
  await m.send({ topic: 'all', notification: { title, body }, android: { priority: 'high', notification: { channelId: CHANNEL, sound: 'default' } } });
}

// অ্যাডমিনকে টেলিগ্রামে জানানো
async function notifyAdmin(text) {
  const tok = process.env.TELEGRAM_BOT_TOKEN, chat = process.env.TELEGRAM_CHAT_ID;
  if (!tok || !chat) return;
  try {
    await fetch(`https://api.telegram.org/bot${tok}/sendMessage`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chat, text }),
    });
  } catch (e) { console.error('telegram error:', e.message); }
}

const safe = (p) => p.catch((e) => console.error('push error:', e.message));
module.exports = { registerToken, removeToken, sendToUser, broadcast, notifyAdmin, safe };
