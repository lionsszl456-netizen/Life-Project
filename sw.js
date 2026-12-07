/* Life Project — service worker
   Para publicar uma versão nova do app, troque o número em CACHE (ex.: v2). */
const CACHE = 'life-project-v159';
const ARQUIVOS = ['./', 'index.html', 'manifest.webmanifest', 'icon-192.png', 'icon-512.png', 'icon-maskable-512.png', 'icon-notif.png'];
const FONTES = ['fonts.googleapis.com', 'fonts.gstatic.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => Promise.all(ARQUIVOS.map(a => c.add(a).catch(() => {})))).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

// Rede primeiro (com limite de 3 s) e cache como reserva: online você sempre vê a versão mais nova,
// offline ou com sinal ruim abre na hora a versão guardada.
function redeComFallback(req) {
  // reserva de navegação: a própria página guardada ("./") e, por fim, index.html
  const doCache = () => caches.match(req, { ignoreSearch: true }).then(r => r || (req.mode === 'navigate' ? caches.match('./', { ignoreSearch: true }).then(x => x || caches.match('index.html')) : undefined));
  // Sem rede (o navegador já sabe): nem espera os 3 s — abre direto do cache. Se faltar algo no cache, ainda tenta a rede.
  if (self.navigator && self.navigator.onLine === false) return doCache().then(r => r || fetch(req).catch(() => Response.error()));
  return new Promise(resolve => {
    let respondeu = false;
    const responde = r => { if (!respondeu) { respondeu = true; resolve(r); } };
    // Rede lenta (3 s): se houver cache, mostra o cache; se NÃO houver, continua esperando a rede (nunca devolve erro com rede disponível).
    const t = setTimeout(() => { doCache().then(r => { if (r) responde(r); }).catch(() => {}); }, 3000);
    fetch(req).then(res => {
      clearTimeout(t);
      if (res && res.status === 200) { const cp = res.clone(); caches.open(CACHE).then(c => c.put(req, cp)).catch(() => {}); }   // só 200 completo: 206 (parcial) quebraria o cache
      responde(res);
    }).catch(() => {
      // Rede falhou de vez: cache; sem cache, aí sim erro.
      clearTimeout(t);
      doCache().then(r => responde(r || Response.error())).catch(() => responde(Response.error()));
    });
  });
}

// Fontes: cache primeiro, atualiza em segundo plano (guarda na 1ª visita com internet)
function fonte(req) {
  return caches.open(CACHE).then(c => c.match(req).then(hit => {
    const busca = fetch(req).then(res => { if (res && (res.status === 200 || res.type === 'opaque')) c.put(req, res.clone()).catch(() => {}); return res; }).catch(() => hit);
    return hit || busca;
  }));
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (FONTES.includes(url.hostname)) { e.respondWith(fonte(req)); return; }
  if (url.origin === location.origin) e.respondWith(redeComFallback(req));
});

// ── Notificações da Agenda ───────────────────────────────────────────────────
// A página manda a lista dos próximos avisos (lp-alertas); aqui ela fica em IndexedDB e é conferida
// quando a página pede, ao receber um periodicsync (Chrome/Android, app instalado) e a cada mensagem.
const DB = 'lp-notif', ST = 'kv';
function idb() {
  return new Promise((res, rej) => {
    const r = indexedDB.open(DB, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(ST);
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function kvGet(k) {
  return idb().then(db => new Promise((res, rej) => {
    const q = db.transaction(ST).objectStore(ST).get(k);
    q.onsuccess = () => res(q.result); q.onerror = () => rej(q.error);
  }));
}
function kvSet(k, v) {
  return idb().then(db => new Promise((res, rej) => {
    const t = db.transaction(ST, 'readwrite'); t.objectStore(ST).put(v, k);
    t.oncomplete = () => res(); t.onerror = () => rej(t.error);
  }));
}
// Tudo que mexe nos avisos passa por uma fila e por um lock do navegador (vale até entre instâncias do service worker),
// para que duas verificações nunca rodem ao mesmo tempo.
const comLock = fn => (self.navigator && self.navigator.locks) ? self.navigator.locks.request('lp-verificar', fn) : fn();
let fila = Promise.resolve();
const enfileira = fn => (fila = fila.then(() => comLock(fn), () => comLock(fn)));
// Um aviso = uma ocorrência do evento (id@dia), mesmo que o horário de disparo mude depois.
const occ = a => String(a.uid).split('@').slice(0, 2).join('@');

function quando(dia) {
  const p = n => (n < 10 ? '0' : '') + n, k = d => d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate());
  const h = new Date(), am = new Date(h.getFullYear(), h.getMonth(), h.getDate() + 1);
  return dia === k(h) ? 'Hoje' : dia === k(am) ? 'Amanhã' : dia.slice(8, 10) + '/' + dia.slice(5, 7);
}

// icon = imagem à direita da notificação (agenda com gráfico, diferente do ícone do app); badge = ícone pequeno do app.
// Som/vibração e permanência na tela; o banner (heads-up) em si depende da categoria de notificação do Android.
const OPCOES = { icon: 'icon-notif.png', badge: 'icon-192.png', vibrate: [250, 120, 250, 120, 250], silent: false, renotify: false, requireInteraction: true };

async function verificar(tol) {
  tol = typeof tol === 'number' ? tol : 0;   // folga de relógio: o push só chega depois que o servidor já considerou o aviso vencido
  let n = 0;
  const lista = (await kvGet('lista')) || [], env = (await kvGet('enviados')) || {}, agora = Date.now();
  let mudou = false;
  for (const a of lista) {
    const k = occ(a);
    if (env[k] || env[a.uid] || a.t > agora + tol || a.exp < agora) continue;
    env[k] = agora;
    await kvSet('enviados', env);   // marca ANTES de mostrar: nunca repete
    try {
      await self.registration.showNotification(a.titulo, Object.assign({
        body: quando(a.dia) + (a.hora ? ' às ' + a.hora : '') + (a.info ? ' · ' + a.info : ''),
        tag: k, data: { dia: a.dia }
      }, OPCOES));
      await kvSet('ultimo', Date.now()); n++;
    } catch (e) { delete env[k]; await kvSet('enviados', env); break; }   // sem permissão: tenta de novo depois
  }
  return n;
}

function hashStr(t) { let h = 5381; for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0; return String(h >>> 0); }
// Envia a lista de avisos ao Worker a partir do service worker: continua mesmo se o app for fechado logo depois de criar o evento.
// Só envia quando a lista muda (o plano gratuito do KV tem poucas gravações por dia).
async function syncServidor() {
  try {
    const srv = await kvGet('srv');
    if (!srv) return;
    const sub = await self.registration.pushManager.getSubscription();
    if (!sub) return;
    const lista = ((await kvGet('lista')) || []).map(a => ({ uid: a.uid, t: a.t, exp: a.exp }));
    const h = hashStr(sub.endpoint + '|' + srv + '|' + JSON.stringify(lista));
    if ((await kvGet('synchash')) === h) return;
    const r = await fetch(srv + '/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ endpoint: sub.endpoint, lista: lista }), keepalive: true });
    if (r.ok) await kvSet('synchash', h);
  } catch (e) {}
}

self.addEventListener('message', e => {
  const d = e.data || {};
  if (d.type === 'lp-alertas') {
    e.waitUntil(enfileira(async () => {
      const lista = Array.isArray(d.lista) ? d.lista : [];
      const env = (await kvGet('enviados')) || {};
      // O registro de avisos já mostrados só expira por idade. (Antes ele era podado pela lista recebida: uma lista vazia ou incompleta
      // na abertura do app apagava o registro e os avisos ainda válidos do dia eram mostrados de novo a cada abertura.)
      const lim = Date.now() - 4 * 86400000;
      Object.keys(env).forEach(k => { if (!(env[k] > lim)) delete env[k]; });
      await kvSet('lista', lista); await kvSet('enviados', env);
      await kvSet('srv', typeof d.srv === 'string' ? d.srv : '');
      await verificar();
      await syncServidor();
    }));
  } else if (d.type === 'lp-info') {
    e.waitUntil((async () => {
      const l = (await kvGet('lista')) || [], u = await kvGet('ultimo'), ag = Date.now();
      const prox = l.filter(a => a.exp >= ag).map(a => a.t).sort((x, y) => x - y)[0] || null;
      if (e.ports && e.ports[0]) e.ports[0].postMessage({ v: CACHE, n: l.length, ultimo: u || null, proximo: prox });
    })());
  } else if (d.type === 'lp-teste-srv') {
    // Teste "com o app fechado": só marca que o próximo push é um teste; quem espera e dispara é o servidor.
    e.waitUntil(kvSet('teste', Date.now()));
  } else if (d.type === 'lp-teste') {
    e.waitUntil(self.registration.showNotification('Life Project', Object.assign({
      body: 'Notificações da agenda funcionando ✅', tag: 'lp-teste'
    }, OPCOES)).catch(() => {}));
  }
});

self.addEventListener('periodicsync', e => {
  if (e.tag === 'lp-agenda') e.waitUntil(enfileira(verificar));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const dia = (e.notification.data && e.notification.data.dia) || '';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(cs => {
    const c = cs.find(x => 'focus' in x);
    if (c) { c.postMessage({ type: 'lp-abrir-agenda', dia }); return c.focus(); }
    return self.clients.openWindow('./' + (dia ? '#agenda-' + dia : ''));
  }));
});

// Push vindo do servidor (vazio): confere os avisos guardados e mostra os que venceram.
// O Chrome exige uma notificação visível a cada push; se nada novo venceu e nenhuma está na tela, mostra um aviso genérico.
self.addEventListener('push', e => {
  e.waitUntil(enfileira(async () => {
    const n = await verificar(120000);
    const tst = await kvGet('teste');   // push de um teste pedido pelo botão: confirma com uma notificação própria
    if (tst && Date.now() - tst < 240000) {
      await kvSet('teste', 0);
      if (!n) await self.registration.showNotification('Life Project', Object.assign({ body: 'Push do servidor recebido com o app fechado ✅', tag: 'lp-teste-srv' }, OPCOES));
      return;
    }
    if (n) return;
    const ult = await kvGet('ultimo');
    if (ult && Date.now() - ult < 120000) return;   // acabou de mostrar um aviso: não repete com um genérico
    const cs = await self.clients.matchAll({ type: 'window' });
    if (cs.some(c => c.visibilityState === 'visible')) return;
    const vis = await self.registration.getNotifications();
    if (vis.length) return;
    await self.registration.showNotification('Life Project', Object.assign({ body: 'Você tem um aviso na Agenda.', tag: 'lp-push' }, OPCOES));
  }));
});
