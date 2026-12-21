'use strict';
// চালান: npm test   (মেমরি ডাটাবেসে চলে, আসল ডাটা ছোঁয় না)
process.env.DEV_DB_PERSIST = '0';
process.env.ADMIN_PASS = 'test-admin-pass';
process.env.JWT_SECRET = 'test-secret-test-secret-test-secret';
delete process.env.FIREBASE_SERVICE_ACCOUNT;
delete process.env.FIREBASE_SERVICE_ACCOUNT_B64;

const assert = require('assert');
const app = require('./server');

let passed = 0;
const ok = (name) => { passed++; console.log('  ✓', name); };

(async () => {
  const server = app.listen(0);
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, token) => {
    const r = await fetch(base + url, {
      method,
      headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, ...(await r.json().catch(() => ({}))) };
  };

  try {
    // --- অ্যাডমিন ---
    let r = await call('POST', '/api/admin/login', { username: 'admin', password: 'wrong' });
    assert.strictEqual(r.status, 401); ok('ভুল অ্যাডমিন পাসওয়ার্ড আটকায়');
    r = await call('POST', '/api/admin/login', { username: 'admin', password: 'test-admin-pass' });
    assert.ok(r.token); const A = r.token; ok('অ্যাডমিন লগইন');

    r = await call('GET', '/api/admin/stats');
    assert.strictEqual(r.status, 401); ok('টোকেন ছাড়া অ্যাডমিন API বন্ধ');

    r = await call('PUT', '/api/admin/settings', {
      payments: { bkash: { enabled: true, number: '01711111111', kind: 'Personal' } },
    }, A);
    assert.ok(r.ok); ok('পেমেন্ট নম্বর সেটিংস সেভ');

    r = await call('POST', '/api/admin/offers',
      { operator: 'gp', title: 'টেস্ট ১জিবি', price: 49, category: 'internet', validity: '৩ দিন' }, A);
    assert.ok(r.ok); const offerId = r.offer.id; ok('অফার তৈরি');

    // --- ইউজার ---
    r = await call('POST', '/api/register', { name: 'রহিম', phone: '123', password: 'abcdef' });
    assert.strictEqual(r.status, 400); ok('ভুল নম্বরে রেজিস্ট্রেশন আটকায়');
    r = await call('POST', '/api/register', { name: 'রহিম', phone: '01712345678', password: 'abcdef' });
    assert.ok(r.token); const U = r.token; ok('রেজিস্ট্রেশন');
    r = await call('POST', '/api/register', { name: 'রহিম', phone: '01712345678', password: 'abcdef' });
    assert.strictEqual(r.status, 409); ok('একই নম্বরে দ্বিতীয় অ্যাকাউন্ট হয় না');
    r = await call('POST', '/api/login', { phone: '01712345678', password: 'bad-pass' });
    assert.strictEqual(r.status, 401); ok('ভুল পাসওয়ার্ডে লগইন আটকায়');

    // --- ব্যালেন্স ছাড়া অর্ডার ---
    r = await call('POST', '/api/orders', { type: 'recharge', number: '01812345678', amount: 50 }, U);
    assert.strictEqual(r.status, 402); ok('ব্যালেন্স না থাকলে অর্ডার হয় না');

    // --- ডিপোজিট ---
    r = await call('POST', '/api/deposits', { method: 'nagad', amount: 100, senderNumber: '01712345678', trxId: 'ABC123XYZ' }, U);
    assert.strictEqual(r.status, 400); ok('বন্ধ পেমেন্ট মাধ্যমে ডিপোজিট আটকায়');
    r = await call('POST', '/api/deposits', { method: 'bkash', amount: 200, senderNumber: '01712345678', trxId: 'abc123xyz' }, U);
    assert.ok(r.ok); const depId = r.deposit.id; ok('ডিপোজিট রিকোয়েস্ট');
    r = await call('POST', '/api/deposits', { method: 'bkash', amount: 200, senderNumber: '01712345678', trxId: 'ABC123XYZ' }, U);
    assert.strictEqual(r.status, 409); ok('একই TrxID দুবার ব্যবহার করা যায় না');

    r = await call('POST', `/api/admin/deposits/${depId}/approve`, {}, A);
    assert.ok(r.ok); ok('ডিপোজিট অ্যাপ্রুভ');
    r = await call('POST', `/api/admin/deposits/${depId}/approve`, {}, A);
    assert.strictEqual(r.status, 409); ok('একই ডিপোজিট দুবার অ্যাপ্রুভ হয় না (ডাবল ক্রেডিট নেই)');
    r = await call('GET', '/api/me', null, U);
    assert.strictEqual(r.user.balance, 200); ok('ব্যালেন্স ২০০');

    // --- অর্ডার ---
    r = await call('POST', '/api/orders', { type: 'recharge', number: '01812345678', amount: 5 }, U);
    assert.strictEqual(r.status, 400); ok('সর্বনিম্নের কম রিচার্জ আটকায়');
    r = await call('POST', '/api/orders', { type: 'recharge', number: '01812345678', amount: 50 }, U);
    assert.ok(r.ok); assert.strictEqual(r.balance, 150); assert.strictEqual(r.order.operator, 'robi');
    const o1 = r.order.id; ok('রিচার্জ অর্ডার, ব্যালেন্স ১৫০, অপারেটর রবি শনাক্ত');
    r = await call('POST', '/api/orders', { type: 'recharge', number: '01812345678', amount: 50 }, U);
    assert.strictEqual(r.status, 429); ok('ডাবল-ট্যাপ অর্ডার আটকায়');
    r = await call('POST', '/api/orders', { type: 'offer', number: '01812345678', offerId }, U);
    assert.strictEqual(r.status, 400); ok('GP অফার রবি নম্বরে কেনা যায় না');
    r = await call('POST', '/api/orders', { type: 'offer', number: '01712345679', offerId }, U);
    assert.ok(r.ok); assert.strictEqual(r.balance, 101); const o2 = r.order.id; ok('অফার অর্ডার (৳৪৯), ব্যালেন্স ১০১');

    // --- অ্যাডমিন অর্ডার প্রসেস ---
    r = await call('GET', '/api/admin/orders?status=pending', null, A);
    assert.strictEqual(r.orders.length, 2); ok('অ্যাডমিন ২টি পেন্ডিং অর্ডার দেখে');
    r = await call('POST', `/api/admin/orders/${o1}/complete`, { note: 'ok' }, A);
    assert.strictEqual(r.order.status, 'completed'); ok('অর্ডার সফল');
    r = await call('POST', `/api/admin/orders/${o1}/fail`, {}, A);
    assert.strictEqual(r.status, 409); ok('সফল অর্ডার পরে ফেইল/রিফান্ড করা যায় না');
    r = await call('POST', `/api/admin/orders/${o2}/fail`, { note: 'নম্বর বন্ধ' }, A);
    assert.strictEqual(r.order.status, 'failed'); ok('অর্ডার ব্যর্থ');
    r = await call('POST', `/api/admin/orders/${o2}/fail`, {}, A);
    assert.strictEqual(r.status, 409); ok('একই অর্ডার দুবার রিফান্ড হয় না');
    r = await call('GET', '/api/me', null, U);
    assert.strictEqual(r.user.balance, 150); ok('রিফান্ডের পর ব্যালেন্স ১৫০');

    // --- নতুন আগে সাজানো (ইনডেক্স ছাড়াই) ---
    r = await call('GET', '/api/orders', null, U);
    assert.ok(r.orders.length === 2 && r.orders[0].createdAt >= r.orders[1].createdAt && r.orders[0].id < r.orders[1].id); ok('অর্ডার তালিকায় নতুনটা আগে');
    r = await call('GET', '/api/deposits', null, U);
    assert.strictEqual(r.deposits.length, 1); assert.strictEqual(r.deposits[0].trxId, 'ABC123XYZ'); ok('ডিপোজিট তালিকা ও TrxID ঠিক');

    // --- লেজার ---
    r = await call('GET', '/api/transactions', null, U);
    const sum = r.items.reduce((a, x) => a + x.amount, 0);
    assert.strictEqual(sum, 150); assert.strictEqual(r.items.length, 4); ok('লেজারের যোগফল = ব্যালেন্স (১৫০)');

    // --- নোটিফিকেশন ---
    r = await call('GET', '/api/notifications', null, U);
    assert.strictEqual(r.items.length, 3); assert.strictEqual(r.unread, 3);
    assert.ok(r.items.some((i) => i.title.includes('ব্যালেন্স যোগ')));
    assert.ok(r.items.some((i) => i.title.includes('রিচার্জ সফল')));
    assert.ok(r.items.some((i) => i.title.includes('সম্পন্ন হয়নি'))); ok('ডিপোজিট/সফল/ব্যর্থ — ৩টি নোটিফিকেশন তৈরি, অপঠিত ৩');
    r = await call('POST', '/api/notifications/read', {}, U);
    r = await call('GET', '/api/notifications', null, U);
    assert.strictEqual(r.unread, 0); ok('পড়া হলে অপঠিত ০');
    r = await call('POST', '/api/admin/broadcasts', { title: 'নতুন অফার', body: 'আজ থেকে নতুন প্যাক' }, A);
    assert.ok(r.ok);
    r = await call('GET', '/api/notifications', null, U);
    assert.strictEqual(r.unread, 1); assert.strictEqual(r.items[0].type, 'broadcast'); ok('অ্যাডমিন ঘোষণা সবার নোটিফিকেশনে আসে');
    r = await call('POST', '/api/me/push-token', { token: 'x'.repeat(30) }, U);
    assert.ok(r.ok); ok('পুশ টোকেন জমা');
    r = await call('POST', '/api/me/push-token', { token: 'short' }, U);
    assert.strictEqual(r.status, 400); ok('ভুল টোকেন আটকায়');
    r = await call('DELETE', '/api/me/push-token', { token: 'x'.repeat(30) }, U);
    assert.ok(r.ok); ok('লগআউটে টোকেন মোছা');

    // --- সমান্তরাল অর্ডারে ব্যালেন্স কখনো মাইনাস হয় না ---
    r = await call('POST', '/api/register', { name: 'করিম', phone: '01911111111', password: 'abcdef' });
    const K = r.token;
    await call('POST', '/api/admin/users/01911111111/balance', { amount: 100, note: 'test' }, A);
    const nums = ['01711000001', '01711000002', '01711000003', '01711000004', '01711000005'];
    const res = await Promise.all(nums.map((n) => call('POST', '/api/orders', { type: 'recharge', number: n, amount: 40 }, K)));
    const good = res.filter((x) => x.ok).length;
    assert.strictEqual(good, 2);
    r = await call('GET', '/api/me', null, K);
    assert.strictEqual(r.user.balance, 20); ok('৫টি একসাথে অর্ডারে মাত্র ২টি হয়, ব্যালেন্স ২০ (মাইনাস হয়নি)');

    // --- ব্লক ও অন্যের ডাটা ---
    r = await call('POST', '/api/admin/users/01911111111/block', { blocked: true }, A);
    r = await call('GET', '/api/me', null, K);
    assert.strictEqual(r.status, 403); ok('ব্লক করা ইউজার ঢুকতে পারে না');
    r = await call('GET', '/api/orders', null, U);
    assert.ok(r.orders.every((o) => o.uid === '01712345678')); ok('ইউজার শুধু নিজের অর্ডার দেখে');
    r = await call('GET', '/api/admin/users', null, U);
    assert.strictEqual(r.status, 403); ok('সাধারণ ইউজার অ্যাডমিন API খুলতে পারে না');

    r = await call('GET', '/api/admin/stats', null, A);
    assert.strictEqual(r.stats.users, 2);
    assert.strictEqual(r.stats.todayOrders, 4); assert.strictEqual(r.stats.todayCompleted, 1); assert.strictEqual(r.stats.todayCompletedAmount, 50);
    ok('ড্যাশবোর্ড স্ট্যাটস (আজকের ৪ অর্ডার, ১টি সফল ৳৫০)');
    r = await call('GET', '/api/me', null, U);
    assert.ok(r.user.notifAt > 0 && r.user.seenAt > 0); ok('/me তে নোটিফিকেশনের সময় আসে');

    console.log(`\n✅ সব ${passed}টি টেস্ট পাস`);
    server.close(); process.exit(0);
  } catch (e) {
    console.error('\n❌ টেস্ট ফেল:', e.message);
    console.error(e.stack);
    server.close(); process.exit(1);
  }
})();
