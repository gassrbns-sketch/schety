// Оболочка приложения работает без сети: отдаём из кэша, в фоне обновляем кэш.
// Запросы к api.github.com не перехватываются.
// Background Sync: при выключенном экране занятия из очереди (outbox) отправляет service worker.
importScripts('shared.js');
const CACHE = 'schety-v23';
const ASSETS = ['./', 'index.html', 'style.css', 'shared.js', 'app.js', 'manifest.webmanifest', 'icon.svg', 'icon-192.png', 'icon-512.png'];

self.addEventListener('install', e => {
  // cache: 'reload' — мимо HTTP-кэша браузера: GitHub Pages разрешает держать файлы 10 минут,
  // и без этого в новую версию попадали старые app.js/style.css.
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(ASSETS.map(u => new Request(u, { cache: 'reload' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;
  const key = req.mode === 'navigate' ? 'index.html' : req;
  e.respondWith(caches.open(CACHE).then(async cache => {
    const cached = await cache.match(key, { ignoreSearch: true });
    const network = fetch(req, { cache: 'no-cache' }).then(res => {
      if (res.ok) cache.put(key, res.clone());
      return res;
    }).catch(() => null);
    if (cached) { e.waitUntil(network); return cached; }
    return (await network) || new Response('Нет сети', { status: 503 });
  }));
});

/* ---------- Background Sync: отправка занятий, пока экран выключен ---------- */

const FETCH_TIMEOUT_MS = 20_000;

function idb(mode, fn) {
  return new Promise((res, rej) => {
    const r = indexedDB.open('schety', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onerror = () => rej(r.error);
    r.onsuccess = () => {
      const tx = r.result.transaction('kv', mode);
      const req = fn(tx.objectStore('kv'));
      tx.oncomplete = () => { r.result.close(); res(req && req.result); };
      tx.onerror = () => { r.result.close(); rej(tx.error); };
    };
  });
}
const idbGet = k => idb('readonly', s => s.get(k));
const idbSet = (k, v) => idb('readwrite', s => s.put(v, k));

async function gh(settings, method, path, body) {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  const url = `https://api.github.com/repos/${encodeURIComponent(settings.owner)}/${encodeURIComponent(settings.repo)}/contents/`
    + path.split('/').map(encodeURIComponent).join('/')
    + (method === 'GET' ? `?ref=${encodeURIComponent(settings.branch)}` : '');
  try {
    return await fetch(url, {
      method, cache: 'no-store', signal: ctl.signal,
      headers: {
        Authorization: `Bearer ${settings.token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } finally {
    clearTimeout(timer);
  }
}

async function ghRead(settings, path) {
  const r = await gh(settings, 'GET', path);
  if (r.status === 404) return { text: null, sha: null };
  if (!r.ok) throw new Error(`GitHub ${r.status} при чтении ${path}`);
  const j = await r.json();
  return { text: b64decode(j.content || ''), sha: j.sha };
}

/** Записать файл; makeText получает свежий текст. Одна повторная попытка при устаревшем sha. */
async function ghWrite(settings, path, makeText, message) {
  for (let attempt = 0; ; attempt++) {
    const { text, sha } = await ghRead(settings, path);
    const r = await gh(settings, 'PUT', path, {
      message, content: b64encode(makeText(text)), branch: settings.branch, ...(sha ? { sha } : {}),
    });
    if (r.ok) return (await r.json()).content.sha;
    if (attempt > 0 || !(r.status === 409 || r.status === 422)) throw new Error(`GitHub ${r.status} при записи ${path}`);
  }
}

async function notify(type) {
  for (const c of await self.clients.matchAll({ type: 'window' })) c.postMessage({ type });
}

async function flushOutbox() {
  const wins = await self.clients.matchAll({ type: 'window' });
  // Страница на экране отправит сама: не дублировать коммиты.
  if (wins.some(c => c.visibilityState === 'visible')) { await notify('sync'); return; }
  const box = await idbGet(OUTBOX_KEY);
  const token = (await idbGet('settings'))?.token;
  if (!box?.items?.length || !token) return;
  const settings = { owner: box.owner, repo: box.repo, branch: box.branch, token };
  let sent = 0;
  for (const item of box.items) {
    const s = await idbGet('session:' + item.id);
    // Занятие уже отправлено страницей или правилось после постановки в очередь — пропустить.
    if (!s || s.sync?.ver !== item.ver || !(s.sync.dirty || s.sync.mdDirty)) continue;
    let sha = s.sync.sha;
    if (item.text != null && s.sync.dirty) sha = await ghWrite(settings, item.path, () => item.text, item.msg);
    if (item.md && s.sync.mdDirty) {
      await ghWrite(settings, item.md.path, old => upsertWorkout(old || '', item.md.header, item.md.body), item.md.msg);
    }
    const fresh = await idbGet('session:' + item.id);
    if (fresh && fresh.sync?.ver === item.ver) {
      fresh.sync = { ...fresh.sync, sha, dirty: false, mdDirty: item.md ? false : fresh.sync.mdDirty, sentAt: Date.now(), error: null };
      await idbSet('session:' + item.id, fresh);
    }
    sent++;
  }
  const rest = ((await idbGet(OUTBOX_KEY))?.items || []).filter(x => !box.items.some(y => y.id === x.id && y.ver === x.ver));
  await idbSet(OUTBOX_KEY, { items: rest });
  if (sent) {
    const meta = (await idbGet('meta')) || {};
    await idbSet('meta', { ...meta, lastSync: Date.now(), lastError: null });
    await notify('synced');
  }
}

// Ошибка (нет сети, таймаут) отклоняет waitUntil: браузер сам повторит позже.
self.addEventListener('sync', e => { if (e.tag === SYNC_TAG) e.waitUntil(flushOutbox()); });
