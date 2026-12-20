// সহজ সার্ভিস ওয়ার্কার: API কখনো ক্যাশ হয় না (টাকার তথ্য সবসময় সার্ভার থেকে আসে)
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
