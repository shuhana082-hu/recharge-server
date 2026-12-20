'use strict';
/**
 * রিচার্জ প্রোভাইডার হুক
 *
 * এখন: ম্যানুয়াল মোড। অর্ডার অ্যাডমিন প্যানেলে "অপেক্ষমান" হয়ে আসে,
 *       আপনি নিজে রিচার্জ করে "সফল" চাপেন।
 *
 * পরে: কোনো রিচার্জ প্রোভাইডারের API নিলে dispatch() ফাংশনে তাদের API কল বসান।
 *      সফল হলে markDone(order.id), ব্যর্থ হলে markFailed(order.id, 'কারণ') ডাকুন।
 *      (প্রোভাইডারের ডকুমেন্ট পেলে আমি এটা বসিয়ে দিতে পারব।)
 */
const orders = require('./orders');

async function dispatch(_order) {
  // ম্যানুয়াল মোড: কিছুই করার নেই।
  return null;

  /* উদাহরণ (প্রোভাইডারের ডকুমেন্ট অনুযায়ী বদলাতে হবে):
  const r = await fetch(process.env.PROVIDER_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + process.env.PROVIDER_KEY },
    body: JSON.stringify({ number: order.number, amount: order.amount, operator: order.operator, ref: order.id }),
  });
  const j = await r.json();
  if (j.status === 'success') await orders.markDone(order.id, 'অটো রিচার্জ সফল');
  else if (j.status === 'failed') await orders.markFailed(order.id, j.message || 'প্রোভাইডার ব্যর্থ');
  // অন্যথায় অর্ডার "অপেক্ষমান" থাকবে, অ্যাডমিন দেখে নেবে
  */
}

module.exports = { dispatch, orders };
