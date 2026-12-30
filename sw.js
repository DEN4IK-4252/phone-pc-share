'use strict';

/*
 * Service Worker приложения «На ПК».
 *
 * 1. Перехватывает POST из Android Share Target (manifest.share_target.action),
 *    сохраняет полученные файлы в IndexedDB и сообщает открытым страницам,
 *    что очередь пополнилась. Затем возвращает 303-редирект на index.html.
 * 2. Кэширует статику приложения для быстрого запуска и офлайн-интерфейса.
 *
 * Google Drive API и Google Identity Services не кэшируются.
 */

const VERSION = 'v1';
const CACHE_PREFIX = 'to-pc-static-';
const CACHE_NAME = `${CACHE_PREFIX}${VERSION}`;

const SCOPE = self.registration.scope;
const ORIGIN = self.location.origin;
const SCOPE_PATH = new URL('./', SCOPE).pathname;
const SHARE_PATH = new URL('./share-target', SCOPE).pathname;
const INDEX_URL = new URL('./index.html', SCOPE).href;

const STATIC_ASSETS = [
  './index.html',
  './styles.css',
  './app.js',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
];

const DB_NAME = 'to-pc-inbox';
const DB_VERSION = 1;
const STORE_NAME = 'pending-files';

// -------------------------------------------------------------------------
// Установка и обновление
// -------------------------------------------------------------------------

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      const requests = STATIC_ASSETS.map(
        (path) => new Request(new URL(path, SCOPE).href, { cache: 'reload' })
      );
      await cache.addAll(requests);
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME
          )
          .map((key) => caches.delete(key))
      );
      await self.clients.claim();
    })()
  );
});

// -------------------------------------------------------------------------
// Перехват запросов
// -------------------------------------------------------------------------

self.addEventListener('fetch', (event) => {
  const request = event.request;
  const url = new URL(request.url);

  // Android при нажатии «Поделиться» отправляет POST на action из manifest.
  if (
    request.method === 'POST' &&
    url.origin === ORIGIN &&
    url.pathname === SHARE_PATH
  ) {
    event.respondWith(handleShare(request));
    return;
  }

  // Кэшируем только GET-запросы своего приложения. Запросы к Google
  // (OAuth, Drive API) и другим origin идут напрямую в сеть.
  if (
    request.method !== 'GET' ||
    url.origin !== ORIGIN ||
    !url.pathname.startsWith(SCOPE_PATH)
  ) {
    return;
  }

  if (request.mode === 'navigate') {
    event.respondWith(networkFirstPage(request));
    return;
  }

  event.respondWith(cacheFirst(request));
});

async function networkFirstPage(request) {
  const cache = await caches.open(CACHE_NAME);
  try {
    const response = await fetch(request);
    if (
      response &&
      response.ok &&
      !response.redirected &&
      isAppPage(new URL(request.url).pathname)
    ) {
      await cache.put(INDEX_URL, response.clone());
    }
    return response;
  } catch (error) {
    const cached = await cache.match(INDEX_URL);
    if (cached) {
      return cached;
    }
    return new Response('Нет подключения к интернету.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

function isAppPage(pathname) {
  const indexPagePath = new URL('./index.html', SCOPE).pathname;
  const rootPath = new URL('./', SCOPE).pathname;
  return pathname === indexPagePath || pathname === rootPath;
}

async function cacheFirst(request) {
  const cache = await caches.open(CACHE_NAME);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) {
    return cached;
  }

  try {
    const response = await fetch(request);
    if (response && response.ok && !response.redirected) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (error) {
    return new Response('Нет подключения к интернету.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

// -------------------------------------------------------------------------
// Share Target
// -------------------------------------------------------------------------

async function handleShare(request) {
  try {
    const formData = await request.formData();
    const files = [];
    for (const value of formData.values()) {
      if (value instanceof Blob && typeof value.size === 'number') {
        files.push(value);
      }
    }

    if (!files.length) {
      return redirectToPage('share_error=no-files');
    }

    await saveSharedFiles(files);
    await notifyPages();
    return redirectToPage('shared=1');
  } catch (error) {
    console.error('Не удалось обработать файлы из «Поделиться»:', error);
    return redirectToPage('share_error=1');
  }
}

function redirectToPage(query) {
  return Response.redirect(
    new URL(`./index.html?${query}`, SCOPE).href,
    303
  );
}

async function notifyPages() {
  const pages = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });
  for (const page of pages) {
    page.postMessage({ type: 'INBOX_UPDATED' });
  }
}

// -------------------------------------------------------------------------
// IndexedDB
// -------------------------------------------------------------------------

function makeId() {
  if (self.crypto && typeof self.crypto.randomUUID === 'function') {
    return self.crypto.randomUUID();
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
}

function openInboxDb() {
  return new Promise((resolve, reject) => {
    const request = self.indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () =>
      reject(request.error || new Error('Не удалось открыть IndexedDB'));
    request.onblocked = () =>
      reject(new Error('IndexedDB занята другим окном'));
  });
}

async function saveSharedFiles(files) {
  const db = await openInboxDb();
  try {
    await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      const now = Date.now();

      files.forEach((file, index) => {
        store.put({
          id: makeId(),
          name: file.name || 'file',
          size: file.size,
          type: file.type || 'application/octet-stream',
          blob: file,
          source: 'share',
          createdAt: now + index,
        });
      });

      tx.oncomplete = () => resolve();
      tx.onerror = () =>
        reject(tx.error || new Error('Не удалось сохранить файлы'));
      tx.onabort = () =>
        reject(tx.error || new Error('Сохранение файлов отменено'));
    });
  } finally {
    db.close();
  }
}
