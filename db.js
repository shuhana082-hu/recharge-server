'use strict';
/**
 * ডাটা লেয়ার
 * - FIREBASE_SERVICE_ACCOUNT (বা _B64) সেট থাকলে Firestore ব্যবহার হয় (প্রোডাকশন)।
 * - না থাকলে লোকাল মেমরি ডাটাবেস (শুধু টেস্ট/ডেভেলপমেন্টের জন্য, ফাইলে সেভ হয়)।
 *
 * সব টাকা-পয়সার কাজ tx() এর ভেতরে হয়, যাতে ব্যালেন্স কখনো ভুল না হয়।
 *
 * ইনডেক্স ছাড়া চলার কৌশল: আইডি এমনভাবে বানানো (lib.genId) যে আইডি অনুযায়ী সাজালে নতুনটা আগে আসে।
 * তাই list() এ শুধু where(সমান) + limit দিলেই সবচেয়ে নতুনগুলো আসে, আলাদা Firestore ইনডেক্স লাগে না।
 */
const fs = require('fs');
const path = require('path');

/* ------------------------------------------------------------------ */
/* In-memory (development only)                                        */
/* ------------------------------------------------------------------ */
function makeMemory() {
  const file = process.env.DEV_DB_FILE || path.join(__dirname, 'data', 'dev-db.json');
  const persistOn = process.env.DEV_DB_PERSIST !== '0';
  let data = {};
  if (persistOn) {
    try { data = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (_) { data = {}; }
  }
  let timer = null;
  const persist = () => {
    if (!persistOn) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, JSON.stringify(data));
      } catch (_) { /* ignore */ }
    }, 200);
  };
  const col = (c) => (data[c] = data[c] || {});
  const clone = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));
  const withId = (id, d) => ({ id, ...clone(d) });

  // সব ট্রানজ্যাকশন একটার পর একটা চলবে
  let chain = Promise.resolve();

  const api = {
    kind: 'memory',
    async get(c, id) {
      const d = col(c)[id];
      return d === undefined ? null : withId(id, d);
    },
    async set(c, id, d) { col(c)[id] = clone(d); persist(); },
    async update(c, id, p) {
      if (!col(c)[id]) throw new Error('NOT_FOUND');
      Object.assign(col(c)[id], clone(p)); persist();
    },
    async create(c, id, d) {
      if (col(c)[id] !== undefined) { const e = new Error('EXISTS'); e.exists = true; throw e; }
      col(c)[id] = clone(d); persist();
    },
    async delete(c, id) { delete col(c)[id]; persist(); },
    async list(c, { where, orderBy, dir = 'desc', limit = 100 } = {}) {
      let rows = Object.entries(col(c)).map(([id, d]) => withId(id, d));
      if (where) rows = rows.filter((r) => r[where[0]] === where[1]);
      const byId = !orderBy || orderBy === '__id';
      const key = (r) => (byId ? r.id : r[orderBy]);
      const sign = byId ? 1 : (dir === 'desc' ? -1 : 1); // আইডি সবসময় ছোট→বড় (= নতুন→পুরনো)
      rows.sort((a, b) => {
        const x = key(a), y = key(b);
        if (x === y) return 0;
        return (x > y ? 1 : -1) * sign;
      });
      return rows.slice(0, limit);
    },
    async count(c, where) {
      let rows = Object.values(col(c));
      if (where) rows = rows.filter((r) => r[where[0]] === where[1]);
      return rows.length;
    },
    tx(fn) {
      const run = async () => {
        const ops = [];
        const t = {
          get: (c, id) => api.get(c, id),
          set: (c, id, d) => { ops.push(['set', c, id, d]); },
          update: (c, id, p) => { ops.push(['update', c, id, p]); },
          create: (c, id, d) => { ops.push(['create', c, id, d]); },
        };
        const result = await fn(t);
        // আগে সব চেক, তারপর একসাথে লেখা
        for (const [op, c, id] of ops) {
          if (op === 'create' && col(c)[id] !== undefined) { const e = new Error('EXISTS'); e.exists = true; throw e; }
          if (op === 'update' && !col(c)[id]) throw new Error('NOT_FOUND');
        }
        for (const [op, c, id, d] of ops) {
          if (op === 'update') Object.assign(col(c)[id], clone(d));
          else col(c)[id] = clone(d);
        }
        persist();
        return result;
      };
      const p = chain.then(run, run);
      chain = p.catch(() => {});
      return p;
    },
  };
  return api;
}

/* ------------------------------------------------------------------ */
/* Firestore (production)                                              */
/* ------------------------------------------------------------------ */
function makeFirestore() {
  const admin = require('firebase-admin');
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_B64
    ? Buffer.from(process.env.FIREBASE_SERVICE_ACCOUNT_B64, 'base64').toString('utf8')
    : process.env.FIREBASE_SERVICE_ACCOUNT;
  let sa;
  try { sa = JSON.parse(raw); } catch (e) {
    throw new Error('FIREBASE_SERVICE_ACCOUNT সঠিক JSON নয়: ' + e.message);
  }
  admin.initializeApp({ credential: admin.credential.cert(sa) });
  const fdb = admin.firestore();
  fdb.settings({ ignoreUndefinedProperties: true });

  const ref = (c, id) => fdb.collection(c).doc(id);
  const wrap = (s) => (s.exists ? { id: s.id, ...s.data() } : null);
  const isExists = (e) => e && (e.code === 6 || e.code === 'already-exists');
  const norm = (e) => { if (isExists(e)) e.exists = true; return e; };

  return {
    kind: 'firestore',
    async get(c, id) { return wrap(await ref(c, id).get()); },
    async set(c, id, d) { await ref(c, id).set(d); },
    async update(c, id, p) { await ref(c, id).update(p); },
    async create(c, id, d) { try { await ref(c, id).create(d); } catch (e) { throw norm(e); } },
    async delete(c, id) { await ref(c, id).delete(); },
    async list(c, { where, orderBy, dir = 'desc', limit = 100 } = {}) {
      let q = fdb.collection(c);
      if (where) q = q.where(where[0], '==', where[1]);
      // শুধু where হলে আইডি অনুযায়ী (ছোট→বড় = নতুন→পুরনো) আসে। অন্য ফিল্ডে সাজানো শুধু where ছাড়া ব্যবহার করবেন (ইনডেক্স এড়াতে)
      if (orderBy && orderBy !== '__id') q = q.orderBy(orderBy, dir);
      const s = await q.limit(limit).get();
      return s.docs.map(wrap);
    },
    async count(c, where) {
      let q = fdb.collection(c);
      if (where) q = q.where(where[0], '==', where[1]);
      const s = await q.count().get();
      return s.data().count;
    },
    async tx(fn) {
      try {
        return await fdb.runTransaction(async (t) => {
          const api = {
            get: async (c, id) => wrap(await t.get(ref(c, id))),
            set: (c, id, d) => { t.set(ref(c, id), d); },
            update: (c, id, p) => { t.update(ref(c, id), p); },
            create: (c, id, d) => { t.create(ref(c, id), d); },
          };
          return fn(api);
        });
      } catch (e) { throw norm(e); }
    },
  };
}

const useFirestore = !!(process.env.FIREBASE_SERVICE_ACCOUNT || process.env.FIREBASE_SERVICE_ACCOUNT_B64);
module.exports = useFirestore ? makeFirestore() : makeMemory();
