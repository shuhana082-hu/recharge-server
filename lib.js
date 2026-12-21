'use strict';
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const db = require('./db');

/* ---------------- অপারেটর ---------------- */
const OPERATORS = {
  gp:     { name: 'গ্রামীণফোন', prefixes: ['013', '017'] },
  robi:   { name: 'রবি',         prefixes: ['018'] },
  bl:     { name: 'বাংলালিংক',   prefixes: ['014', '019'] },
  airtel: { name: 'এয়ারটেল',    prefixes: ['016'] },
  tt:     { name: 'টেলিটক',      prefixes: ['015'] },
};
const PHONE_RE = /^01[3-9]\d{8}$/;
const isPhone = (s) => typeof s === 'string' && PHONE_RE.test(s);
function detectOperator(num) {
  const p = String(num).slice(0, 3);
  for (const [k, v] of Object.entries(OPERATORS)) if (v.prefixes.includes(p)) return k;
  return null;
}

/* ---------------- এরর ---------------- */
class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

/* ---------------- আইডি ও সময় ---------------- */
// সময় অনুযায়ী সাজানো আইডি (নতুনটা সবার উপরে দেখাতে সুবিধা)
// উল্টো সময়: নতুন আইডি = ছোট সংখ্যা, তাই আইডি অনুযায়ী সাজালে নতুনটা সবার আগে আসে
const MAX_TS = 9999999999999;
const genId = () => String(MAX_TS - Date.now()).padStart(13, '0') + crypto.randomBytes(3).toString('hex');
// বাংলাদেশ সময়ের তারিখ (YYYY-MM-DD)
const bdDate = (ts = Date.now()) => new Date(ts + 6 * 3600 * 1000).toISOString().slice(0, 10);
const statsId = (ts = Date.now()) => 'day-' + bdDate(ts);
const shortNo = (id) => id.slice(-7).toUpperCase();
const now = () => Date.now();
// বাংলাদেশ সময় (UTC+6) অনুযায়ী আজকের শুরু
function startOfTodayBD() {
  const off = 6 * 3600 * 1000;
  const d = new Date(Date.now() + off);
  d.setUTCHours(0, 0, 0, 0);
  return d.getTime() - off;
}

/* ---------------- সেটিংস ---------------- */
const DEFAULT_SETTINGS = {
  appName: 'রিচার্জ জোন',
  notice: 'স্বাগতম! মোবাইল রিচার্জ ও অফার এখন এক জায়গায়।',
  supportPhone: '',
  supportWhatsapp: '',
  supportTelegram: '',
  payments: {
    bkash:  { enabled: true,  number: '', kind: 'Personal' },
    nagad:  { enabled: true,  number: '', kind: 'Personal' },
    rocket: { enabled: false, number: '', kind: 'Personal' },
    upay:   { enabled: false, number: '', kind: 'Personal' },
  },
  minDeposit: 20,
  maxDeposit: 20000,
  rechargeMin: 10,
  rechargeMax: 1000,
  orderingEnabled: true,
  registrationOpen: true,
  maintenance: false,
  // অটো রিচার্জ (নিজের ফোন): USSD টেমপ্লেট। প্লেসহোল্ডার: {number} {number10} {number88} {amount} {pin}
  agent: {
    enabled: false,
    pollSec: 10,
    templates: {
      gp: { prepaid: '', postpaid: '' }, robi: { prepaid: '', postpaid: '' }, bl: { prepaid: '', postpaid: '' },
      airtel: { prepaid: '', postpaid: '' }, tt: { prepaid: '', postpaid: '' },
    },
    successWords: [],
    failWords: [],
  },
};
const isObj = (x) => x && typeof x === 'object' && !Array.isArray(x);
function deepMerge(base, over) {
  const out = { ...base };
  for (const k of Object.keys(over || {})) {
    out[k] = isObj(base[k]) && isObj(over[k]) ? deepMerge(base[k], over[k]) : over[k];
  }
  return out;
}
let settingsCache = { at: 0, val: null };
async function getSettings(force = false) {
  if (!force && settingsCache.val && Date.now() - settingsCache.at < 8000) return settingsCache.val;
  const s = await db.get('settings', 'main');
  if (s) delete s.id;
  settingsCache = { at: Date.now(), val: deepMerge(DEFAULT_SETTINGS, s || {}) };
  return settingsCache.val;
}
function clearSettingsCache() { settingsCache = { at: 0, val: null }; }

/* ---------------- অথেনটিকেশন ---------------- */
const IS_PROD = process.env.NODE_ENV === 'production';
let JWT_SECRET = process.env.JWT_SECRET;
if (!JWT_SECRET) {
  JWT_SECRET = crypto.randomBytes(32).toString('hex');
  console.warn('⚠️  JWT_SECRET সেট করা নেই। সার্ভার রিস্টার্ট হলে সবাই লগআউট হয়ে যাবে। Render-এ JWT_SECRET দিন।');
}
const signUser = (phone) => jwt.sign({ sub: phone, role: 'user' }, JWT_SECRET, { expiresIn: '30d' });
const signAdmin = () => jwt.sign({ sub: 'admin', role: 'admin' }, JWT_SECRET, { expiresIn: '12h' });

function readToken(req) {
  const h = req.headers.authorization || '';
  if (!h.startsWith('Bearer ')) throw new HttpError(401, 'লগইন করুন');
  try { return jwt.verify(h.slice(7), JWT_SECRET); } catch (_) { throw new HttpError(401, 'সেশন শেষ, আবার লগইন করুন'); }
}
const requireUser = wrap(async (req, _res, next) => {
  const t = readToken(req);
  if (t.role !== 'user') throw new HttpError(401, 'লগইন করুন');
  const u = await db.get('users', t.sub);
  if (!u) throw new HttpError(401, 'অ্যাকাউন্ট পাওয়া যায়নি');
  if (u.status === 'blocked') throw new HttpError(403, 'আপনার অ্যাকাউন্ট বন্ধ করা হয়েছে। সাপোর্টে যোগাযোগ করুন।');
  req.user = u;
  next();
});
const requireAdmin = (req, _res, next) => {
  try {
    const t = readToken(req);
    if (t.role !== 'admin') throw new HttpError(403, 'অনুমতি নেই');
    next();
  } catch (e) { next(e); }
};
const safeEqual = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest();
  const y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};

const publicUser = (u) => ({
  phone: u.id, name: u.name, balance: u.balance, status: u.status, createdAt: u.createdAt,
});

// সর্বশেষ ঘোষণার সময় (১৫ সেকেন্ড ক্যাশ, যাতে ডাটাবেসে বারবার না যেতে হয়)
let bcCache = { at: 0, val: 0 };
async function getBroadcastAt() {
  if (Date.now() - bcCache.at < 15000) return bcCache.val;
  const m = await db.get('meta', 'broadcast');
  bcCache = { at: Date.now(), val: (m && m.lastAt) || 0 };
  return bcCache.val;
}
const clearBroadcastCache = () => { bcCache = { at: 0, val: 0 }; };
// ইউজারের তথ্য + নতুন নোটিফিকেশন আছে কি না জানার তথ্য
async function userView(u) {
  return {
    ...publicUser(u),
    notifAt: Math.max(u.lastNotifAt || 0, await getBroadcastAt()),
    seenAt: u.notifSeenAt || u.createdAt || 0,
  };
}

/* ---------------- লেজার (প্রতিটি টাকার হিসাব) ---------------- */
function ledgerDoc(uid, type, amount, balanceAfter, ref, note) {
  const id = genId();
  return [id, { uid, type, amount, balanceAfter, ref: ref || null, note: note || '', createdAt: now() }];
}

/* ---------------- ইন-অ্যাপ নোটিফিকেশন ---------------- */
function notifDoc(uid, title, body, type, ref) {
  const id = genId();
  return [id, { uid, title, body, type, ref: ref || null, createdAt: now() }];
}

/* ---------------- USSD টেমপ্লেট যাচাই ---------------- */
const USSD_TOKENS = ['{number}', '{number10}', '{number88}', '{amount}', '{pin}'];
function cleanUssd(v) {
  const s = typeof v === 'string' ? v.trim() : '';
  if (!s) return '';
  if (s.length > 60 || !/^[0-9*#{}A-Za-z]+$/.test(s)) throw new HttpError(400, 'USSD কোডে শুধু সংখ্যা, * # আর {number} {amount} {pin} ব্যবহার করা যায়');
  const rest = s.replace(/\{(number|number10|number88|amount|pin)\}/g, '');
  if (/[{}]/.test(rest)) throw new HttpError(400, 'অচেনা প্লেসহোল্ডার। ব্যবহার করুন: ' + USSD_TOKENS.join(' '));
  if (!/[*#]/.test(s)) throw new HttpError(400, 'USSD কোডে * বা # থাকতে হবে');
  return s;
}

/* ---------------- ইনপুট ভ্যালিডেশন ---------------- */
const str = (v, max = 200) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
function int(v) {
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  return Number.isInteger(n) ? n : NaN;
}

module.exports = {
  OPERATORS, isPhone, detectOperator, HttpError, wrap, genId, shortNo, now, startOfTodayBD,
  DEFAULT_SETTINGS, getSettings, clearSettingsCache,
  IS_PROD, signUser, signAdmin, requireUser, requireAdmin, safeEqual, publicUser,
  ledgerDoc, notifDoc, cleanUssd, str, int, bdDate, statsId, userView, clearBroadcastCache,
};
