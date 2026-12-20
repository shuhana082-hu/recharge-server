'use strict';
/**
 * নমুনা অফার যোগ করার স্ক্রিপ্ট:  npm run seed
 * ⚠️ এগুলো শুধু নমুনা। দাম, ডেটা/মিনিট ও মেয়াদ আসল নয়।
 * অ্যাডমিন প্যানেল → অফার থেকে নিজের আসল অফার দিয়ে বদলে নিন (বা নমুনাগুলো মুছে দিন)।
 */
require('dotenv').config();
const db = require('./db');
const L = require('./lib');

const sample = [
  ['gp', 'নমুনা: ১ জিবি ইন্টারনেট', 'internet', 49, '৩ দিন'],
  ['gp', 'নমুনা: ৫ জিবি ইন্টারনেট', 'internet', 149, '৭ দিন'],
  ['gp', 'নমুনা: ৩০০ মিনিট', 'minute', 99, '৭ দিন'],
  ['robi', 'নমুনা: ২ জিবি ইন্টারনেট', 'internet', 79, '৫ দিন'],
  ['robi', 'নমুনা: ১০ জিবি + ১০০ মিনিট', 'combo', 299, '৩০ দিন'],
  ['bl', 'নমুনা: ৩ জিবি ইন্টারনেট', 'internet', 99, '৭ দিন'],
  ['bl', 'নমুনা: ২০০ মিনিট', 'minute', 79, '৭ দিন'],
  ['airtel', 'নমুনা: ২ জিবি ইন্টারনেট', 'internet', 69, '৫ দিন'],
  ['tt', 'নমুনা: ১ জিবি ইন্টারনেট', 'internet', 39, '৩ দিন'],
];

(async () => {
  const existing = await db.count('offers');
  if (existing > 0) { console.log(`অফার আগেই আছে (${existing}টি), সিড বাদ দেওয়া হলো।`); process.exit(0); }
  let i = 0;
  for (const [operator, title, category, price, validity] of sample) {
    await new Promise((r) => setTimeout(r, 3)); // আইডি আলাদা রাখতে
    await db.set('offers', L.genId(), { operator, title, category, price, validity, description: '', sort: i++, active: true, createdAt: L.now() });
  }
  console.log(`✅ ${sample.length}টি নমুনা অফার যোগ হয়েছে।`);
  setTimeout(() => process.exit(0), 500);
})().catch((e) => { console.error(e); process.exit(1); });
