// 오프라인에서도 앱이 열리도록 프로젝트 파일을 기기에 저장해 두는 파일입니다.
// 사용자 데이터(일기 내용)는 여기에 저장하지 않습니다. 앱 파일만 저장합니다.
// 파일을 수정했으면 아래 CACHE_VERSION 숫자를 올려야 새 파일이 반영됩니다.
const CACHE_VERSION = 'v4';
const CACHE_NAME = `diary-app-${CACHE_VERSION}`;

const APP_FILES = [
  './',
  './index.html',
  './manifest.json',
  './css/style.css',
  './js/app.js',
  './js/crypto.js',
  './js/storage.js',
  './js/backup.js',
  './js/config.js',
  './js/server.js',
  './js/sync.js',
  './icons/icon-180.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_FILES))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  // 예전 버전의 저장분을 지웁니다.
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(names.filter((n) => n !== CACHE_NAME).map((n) => caches.delete(n)))
    )
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  // 같은 주소(앱 파일)만 처리하고, 외부 주소는 건드리지 않습니다.
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  event.respondWith(
    caches.match(event.request).then((cached) => cached || fetch(event.request))
  );
});
