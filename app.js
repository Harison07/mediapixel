let APP = {
  token: null,
  user: null,
  sizes: [],
  products: [],
  services: [],
  movements: [],
  invoices: [],
  users: [],
  categories: {},
  cart: [],
  fullPaid: false
};

const $ = id => document.getElementById(id);
const money = n => new Intl.NumberFormat('fr-FR').format(Number(n) || 0) + ' Ar';

const dateText = value => {
  if (!value) return '—';
  const d = new Date(value);
  return isNaN(d) ? String(value) : d.toLocaleString('fr-FR');
};

const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
}[c]));

function toast(message, isError = false) {
  if (isError && message === OFFLINE_MSG) return;   // lecture automatique hors ligne : l'indicateur suffit

  $('toastText').textContent = message;
  $('appToast').classList.toggle('text-danger', isError);
  bootstrap.Toast.getOrCreateInstance($('appToast'), { delay: 5000 }).show();
}

/* ===== Mode hors ligne : file d'attente locale + synchronisation automatique ===== */
const OFFLINE_MSG = 'Hors ligne';   // erreur silencieuse des lectures automatiques (pas de message à l'écran)

// Enregistrements pouvant être mis en attente hors ligne, puis rejoués dès le retour d'Internet
const OFFLINE_FNS = new Set(['createInvoice', 'addPayment', 'addMovement', 'addExpense', 'saveProforma']);

// Lectures sans effet de bord : un échec réseau passager est retenté une fois, en silence
const READ_ONLY_CALLS = new Set([
  'getAppData', 'getDataVersion', 'getStockReport', 'chatSync',
  'getUsersPresence', 'getDailyAdvanceReport', 'getInvoiceDetails', 'getProformaDetails'
]);

// Appels automatiques : hors ligne, on les ignore sans afficher d'erreur
const SILENT_OFFLINE = new Set([
  'getAppData', 'getDataVersion', 'chatSync', 'touchSession', 'getUsersPresence', 'getDailyAdvanceReport'
]);

const NO_RETRY = /session|expir|bloqu|réservée|mot de passe|introuvable|invalide/i;
const NET_ERR = /network|failed to fetch|load failed|timeout|timed out|unreachable|offline|err_|connection|réseau/i;

let netDown = false;    // une requête a échoué faute de réseau alors que le navigateur se croit en ligne
const isOffline = () => !navigator.onLine || netDown;
const looksNetwork = e => !navigator.onLine || NET_ERR.test(String((e && e.message) || e || ''));

function markNetDown() {
  if (netDown) return;
  netDown = true;
  updateNetBanner();
  startProbe();
}

/* ===== Pont vers le serveur : API Apps Script (fetch) ===== */
const API_TIMEOUT_MS = 90000;
const API_LONG_RE = /^(chatUpload|getChatFile|sendChatMessage)/;

const apiConfigured = () => typeof API_URL === 'string' && /^https:\/\/script\.google\.com\//.test(API_URL);
const hasGoogleRun = () => typeof google !== 'undefined' && google.script && google.script.run;

function apiFetch(fn, args) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), API_LONG_RE.test(fn) ? 180000 : API_TIMEOUT_MS);

  // text/plain : requête « simple », donc sans pré-requête CORS (que Apps Script ne sait pas traiter)
  return fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body: JSON.stringify({ fn, args }),
    redirect: 'follow',
    signal: ctrl.signal
  })
    .then(res => res.text())
    .then(text => {
      let json;

      try { json = JSON.parse(text); } catch (e) {
        throw new Error('Réponse inattendue du serveur. Vérifiez le déploiement Apps Script (accès « Tout le monde ») et l\u2019adresse dans config.js.');
      }

      if (!json.ok) throw new Error(json.error || 'Erreur du serveur.');
      return json.result;
    })
    .catch(e => {
      if (e && e.name === 'AbortError') throw new Error('Délai dépassé (timeout) : le serveur ne répond pas.');
      throw e;
    })
    .finally(() => clearTimeout(timer));
}

/** Une seule tentative, avec le jeton de session actuel (sauf connexion / renouvellement). */
function rawCall(fn, args) {
  const full = (fn === 'login' || fn === 'refreshSession') ? args : [APP.token, ...args];
  let p;

  if (apiConfigured()) p = apiFetch(fn, full);
  else if (hasGoogleRun()) {
    p = new Promise((resolve, reject) => {
      google.script.run
        .withSuccessHandler(resolve)
        .withFailureHandler(e => reject(new Error((e && e.message) || e)))[fn](...full);
    });
  } else p = Promise.reject(new Error('Adresse de l\u2019API non configurée : renseignez API_URL dans config.js.'));

  return p.then(r => {
    if (netDown) { netDown = false; setTimeout(onBackOnline, 0); }
    return r;
  });
}

const sessionLostError = () => new Error('Session expirée. Veuillez vous reconnecter.');

/**
 * Appel serveur brut (jamais mis en file) :
 *  - session ouverte hors ligne → on rouvre d'abord une vraie session avec le jeton d'appareil ;
 *  - session expirée côté serveur → renouvelée en silence avec le jeton d'appareil, puis l'appel est refait une fois.
 */
function callServer(fn, args) {
  const direct = fn === 'login' || fn === 'refreshSession';
  const first = (!direct && !APP.token && APP.offlineSession) ? resumeSession() : Promise.resolve();

  return first
    .then(() => rawCall(fn, args))
    .catch(err => {
      if (!direct && APP.user && OFFSTORE.available && /Session expirée/i.test(err.message)) {
        return resumeSession().then(() => rawCall(fn, args));
      }

      throw err;
    });
}

/** Rouvre une session serveur avec le jeton de cet appareil. C'est ici qu'un compte bloqué l'est réellement. */
let resumePromise = null;

function resumeSession() {
  if (resumePromise) return resumePromise;

  const username = APP.user && APP.user.username;
  if (!username) return Promise.reject(sessionLostError());

  resumePromise = (async () => {
    const creds = await OFFSTORE.getCreds(username).catch(() => null);
    if (!creds || !creds.deviceToken) throw sessionLostError();

    let r;

    try {
      r = await rawCall('refreshSession', [username, creds.deviceToken]);
    } catch (e) {
      if (looksNetwork(e)) throw e;

      if (/bloqu|introuvable/i.test(e.message)) {
        await OFFSTORE.forget(username).catch(() => {});
        APP.token = null;
        APP.offlineSession = false;
        endSessionUI(e.message);
        throw e;
      }

      await OFFSTORE.patchCreds(username, { deviceToken: '' }).catch(() => {});   // jeton refusé ou expiré
      throw sessionLostError();
    }

    // Mot de passe changé depuis un autre appareil : l'empreinte locale n'est plus valable
    if (creds.stamp && r.stamp && creds.stamp !== r.stamp) {
      await OFFSTORE.forget(username).catch(() => {});
      APP.token = null;
      APP.offlineSession = false;
      endSessionUI('Votre mot de passe a été modifié. Reconnectez-vous avec Internet.');
      throw new Error('Mot de passe modifié.');
    }

    APP.token = r.token;
    APP.user = r.user;
    APP.offlineSession = false;
    updateNetBanner();
    return r;
  })().finally(() => { resumePromise = null; });

  return resumePromise;
}

/** Le serveur répond-il ? (sans jeton) */
function pingServer() {
  if (!apiConfigured()) return Promise.resolve(false);

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 8000);

  return fetch(API_URL + (API_URL.includes('?') ? '&' : '?') + 'api=1', { cache: 'no-store', signal: ctrl.signal })
    .then(r => r.json())
    .then(j => {
      if (j && j.ok && netDown) { netDown = false; onBackOnline(); }
      return !!(j && j.ok);
    })
    .catch(() => false)
    .finally(() => clearTimeout(timer));
}

/* --- copie locale des lectures (consultation hors ligne) --- */
const CACHEABLE = new Set(['getAppData', 'getDailyAdvanceReport', 'getInvoiceDetails', 'getProformaDetails', 'getStockReport']);
const cacheInfo = {};   // fn → date d'enregistrement des données affichées quand elles viennent de l'appareil

function storeRead(fn, args, result) {
  const user = APP.user && APP.user.username;
  if (!user || !OFFSTORE.available) return;

  if (fn === 'getAppData') cacheInfo.getAppData = 0;
  OFFSTORE.putRead(user, fn, args, result).catch(() => {});
}

function cachedRead(fn, args) {
  const user = APP.user && APP.user.username;
  const miss = () => Object.assign(
    new Error(SILENT_OFFLINE.has(fn) ? OFFLINE_MSG : 'Ces données ne sont pas disponibles hors ligne.'),
    { offline: true });

  if (!user || !OFFSTORE.available) return Promise.reject(miss());

  return OFFSTORE.getRead(user, fn, args).then(rec => {
    if (!rec) throw miss();
    cacheInfo[fn] = rec.t;
    return rec.value;
  }, () => { throw miss(); });
}

/** Instantané « getAppData » de l'écran (avec les opérations en attente déjà reflétées), pour un redémarrage hors ligne. */
function persistSnapshot() {
  const user = APP.user && APP.user.username;
  if (!user || !OFFSTORE.available || !APP.dataVersion) return;

  const keys = ['dataVersion', 'appName', 'user', 'sizes', 'categories', 'stockReport', 'services', 'clients',
    'clientInvoices', 'paymentModes', 'movements', 'invoices', 'proformas', 'users'];
  const snap = {};

  keys.forEach(k => { if (APP[k] !== undefined) snap[k] = APP[k]; });
  OFFSTORE.putRead(user, 'getAppData', [], snap).catch(() => {});
}

let prefetching = false;
const PREFETCH_STALE_MS = 6 * 3600 * 1000;

/** En arrière-plan : garde sur l'appareil le détail des dernières factures et proformas (impression hors ligne). */
async function prefetchDetails() {
  if (prefetching || isOffline() || !APP.token || !APP.user || !OFFSTORE.available) return;

  prefetching = true;
  const user = APP.user.username;

  try {
    const jobs = [
      ...(APP.invoices || []).slice(0, 40).map(r => ['getInvoiceDetails', String(r[0])]),
      ...(APP.proformas || []).slice(0, 20).map(p => ['getProformaDetails', String(p.id)])
    ];

    for (const [fn, id] of jobs) {
      if (isOffline() || !APP.token || !APP.user || APP.user.username !== user) break;

      const age = await OFFSTORE.readAge(user, fn, [id]).catch(() => Date.now());
      if (age && Date.now() - age < PREFETCH_STALE_MS) continue;

      try { await server(fn, id); } catch (e) { if (looksNetwork(e)) break; }
      await new Promise(r => setTimeout(r, 300));
    }
  } finally {
    prefetching = false;
  }
}

function server(fn, ...args) {
  if (OFFLINE_FNS.has(fn)) return serverWrite(fn, args);

  if (isOffline()) {
    // Les données déjà affichées (avec les opérations en attente) sont plus à jour que la copie de l'appareil
    const keepScreen = fn === 'getAppData' && APP.dataVersion;

    if (CACHEABLE.has(fn) && !keepScreen) return cachedRead(fn, args);

    const msg = SILENT_OFFLINE.has(fn) ? OFFLINE_MSG
      : fn === 'login' ? 'Connexion Internet requise pour se connecter.'
      : 'Connexion Internet requise pour cette action.';

    return Promise.reject(Object.assign(new Error(msg), { offline: true }));
  }

  return callServer(fn, args)
    .catch(err => {
      if (!READ_ONLY_CALLS.has(fn) || NO_RETRY.test(err.message)) throw err;
      return new Promise(r => setTimeout(r, 800)).then(() => callServer(fn, args));
    })
    .then(result => {
      if (CACHEABLE.has(fn)) storeRead(fn, args, result);
      return result;
    })
    .catch(err => {
      // Compte bloqué par l'administrateur pendant la session : retour à la connexion avec le message
      if (fn !== 'login' && /bloqué par l.administrateur/i.test(err.message)) {
        APP.token = null;
        APP.user = null;
        showLogin(err.message);
      }

      if (looksNetwork(err)) {
        markNetDown();

        // Connexion instable : on affiche la copie de l'appareil plutôt qu'une erreur
        if (CACHEABLE.has(fn) && !(fn === 'getAppData' && APP.dataVersion)) return cachedRead(fn, args).catch(() => { throw err; });
      }

      throw err;
    });
}

/* --- file d'attente (conservée dans le navigateur, un jeu par compte) --- */
const OFFQ_KEY = 'mp_offline_queue_v1';
let OFFQ = [];
let offqWarned = false;

function offqLoadAll() {
  try { return JSON.parse(localStorage.getItem(OFFQ_KEY) || '{}') || {}; } catch (e) { return {}; }
}

function offqSave() {
  if (!APP.user) return;

  try {
    const all = offqLoadAll();

    if (OFFQ.length) all[APP.user.username] = OFFQ;
    else delete all[APP.user.username];

    localStorage.setItem(OFFQ_KEY, JSON.stringify(all));
  } catch (e) {
    if (!offqWarned) {
      offqWarned = true;
      toast('Stockage local indisponible : ne fermez pas la page avant la synchronisation.', true);
    }
  }
}

/** À appeler après la connexion : récupère les opérations restées en attente pour ce compte. */
function offqLoad() {
  OFFQ = APP.user ? (offqLoadAll()[APP.user.username] || []) : [];
  updateNetBanner();
}

const newOpId = () => (window.crypto && crypto.randomUUID)
  ? crypto.randomUUID()
  : 'op-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);

function describeOp(fn, args) {
  const a0 = args[0] || {};

  switch (fn) {
    case 'createInvoice': {
      const total = (a0.items || []).reduce((s, i) => s + Number(i.price) * Number(i.quantity), 0);
      return `Facture — ${a0.client || ''} — ${money(total)}`;
    }
    case 'addPayment':
      return `Encaissement ${money(args[1])} — facture ${args[0]}`;
    case 'addMovement': {
      const p = (APP.products || []).find(x => x.id === a0.productId);
      const name = p ? [p.model, p.color, p.size].filter(Boolean).join(' - ') : a0.productId;
      return `${a0.type === 'ENTREE' ? 'Entrée' : 'Sortie'} de stock — ${a0.quantity} × ${name}`;
    }
    case 'addExpense':
      return `Dépense ${money(a0.amount)} — ${a0.reason || ''}`;
    case 'saveProforma':
      return `Proforma — ${(args[1] || {}).client || ''}`;
    default:
      return fn;
  }
}

/** Reflète l'opération dans l'affichage (stock, reste à payer) en attendant la synchronisation. */
function applyOptimistic(op) {
  try {
    const rep = APP.stockReport || [];
    const find = id => rep.find(p => p.id === id);

    if (op.fn === 'createInvoice') {
      const need = {};

      ((op.args[0] || {}).items || []).filter(i => i.kind !== 'PRINT').forEach(i => {
        need[i.productId] = (need[i.productId] || 0) + Number(i.quantity);
      });

      const short = Object.keys(need).some(id => { const x = find(id); return !x || x.stock < need[id]; });

      // Stock insuffisant : ce sera une commande (aucun stock déduit)
      if (!short) Object.keys(need).forEach(id => { find(id).stock -= need[id]; });
    } else if (op.fn === 'addMovement') {
      const d = op.args[0] || {};
      const x = find(d.productId);
      const q = Number(d.quantity) || 0;

      if (x) x.stock += d.type === 'ENTREE' ? q : -q;
    } else if (op.fn === 'addPayment') {
      const amount = Number(op.args[1]) || 0;

      [APP.invoices, APP.clientInvoices].forEach(list => (list || []).forEach(r => {
        if (String(r[0]) !== String(op.args[0])) return;

        const rem = invoiceRemaining(r);
        r[8] = (Number(r[8]) || 0) + amount;
        r[9] = Math.max(0, rem - amount);
      }));
    }

    renderAll();
    persistSnapshot();
  } catch (e) { /* l'affichage sera corrigé à la prochaine synchronisation */ }
}

function queuedResult(op) {
  return {
    offline: true,
    queued: true,
    opId: op.id,
    message: op.fn === 'createInvoice'
      ? 'Hors ligne : facture enregistrée sur cet appareil. Elle sera créée, numérotée et imprimable dès le retour de la connexion.'
      : 'Hors ligne : enregistré sur cet appareil, il sera synchronisé automatiquement.'
  };
}

/** Enregistrement : envoyé tout de suite si possible, sinon mis en attente (rejeu sans doublon côté serveur). */
function serverWrite(fn, args) {
  const op = { id: newOpId(), fn, args, t: Date.now(), status: 'pending', label: describeOp(fn, args) };

  const enqueue = () => {
    OFFQ.push(op);
    offqSave();
    applyOptimistic(op);
    updateNetBanner();
    return queuedResult(op);
  };

  if (isOffline()) return Promise.resolve(enqueue());

  return callServer('syncOfflineOp', [op.id, fn, args]).catch(err => {
    if (looksNetwork(err)) {            // réponse perdue ou réseau coupé : le serveur ne refera pas l'opération (même identifiant)
      markNetDown();
      return enqueue();
    }

    throw err;
  });
}

let flushPromise = null;
let flushing = false;

/** Envoie les opérations en attente, dans l'ordre. Renvoie true si quelque chose a changé. */
function flushQueue() {
  if (flushPromise) return flushPromise;
  if (!APP.token || !APP.user || isOffline()) return Promise.resolve(false);
  if (!OFFQ.some(o => o.status !== 'failed')) return Promise.resolve(false);

  flushing = true;
  updateNetBanner();

  flushPromise = (async () => {
    let done = 0;
    let refused = 0;

    for (const op of OFFQ.filter(o => o.status !== 'failed')) {
      if (!APP.token) break;

      try {
        await callServer('syncOfflineOp', [op.id, op.fn, op.args]);
        OFFQ = OFFQ.filter(o => o.id !== op.id);
        offqSave();
        done++;
      } catch (e) {
        if (handleSessionError(e)) break;                       // reconnexion nécessaire : tout est conservé
        if (looksNetwork(e)) { markNetDown(); break; }           // réseau reparti : on réessaiera

        op.status = 'failed';                                   // refusée par le serveur (ex. stock insuffisant)
        op.error = e.message;
        offqSave();
        refused++;
      }
    }

    if (done) toast(`${done} opération(s) hors ligne synchronisée(s).`);
    if (refused) toast(`${refused} opération(s) refusée(s) par le serveur : ouvrez l'indicateur en bas à gauche pour voir le motif.`, true);

    return done + refused > 0;
  })().finally(() => {
    flushPromise = null;
    flushing = false;
    updateNetBanner();
  });

  return flushPromise;
}

function onBackOnline() {
  netDown = false;
  updateNetBanner();
  updateLoginNote();

  const go = () => flushQueue().then(changed => (changed ? refresh() : syncCheck(true)));

  // Session ouverte hors ligne : on obtient d'abord une vraie session (compte bloqué ? mot de passe changé ?)
  if (!APP.token && APP.offlineSession) {
    resumeSession().then(go).catch(e => { if (!handleSessionError(e) && looksNetwork(e)) markNetDown(); });
    return;
  }

  if (APP.token) go();
}

/** Connexion « en ligne » mais sans Internet : on sonde le serveur toutes les 6 s jusqu'au retour. */
let probeTimer = null;

function startProbe() {
  if (probeTimer) return;

  probeTimer = setInterval(() => {
    if (!netDown && navigator.onLine) { clearInterval(probeTimer); probeTimer = null; return; }
    if (!navigator.onLine) return;

    if (APP.token) callServer('getDataVersion', []).catch(() => {});
    else pingServer();
  }, 6000);
}

/* --- indicateur et fenêtre « opérations en attente » --- */
function updateNetBanner() {
  const b = document.getElementById('netBanner');
  if (!b) return;

  const pending = OFFQ.filter(o => o.status !== 'failed').length;
  const failed = OFFQ.length - pending;
  let cls = '';
  let html = '';

  if (!APP.user || (!APP.token && !APP.offlineSession)) html = '';
  else if (isOffline()) { cls = 'is-off'; html = `<i class="bi bi-wifi-off me-1"></i>Hors ligne${pending ? ` · ${pending} en attente` : ''}`; }
  else if (APP.offlineSession && !APP.token) { cls = 'is-sync'; html = '<i class="bi bi-arrow-repeat me-1"></i>Reconnexion…'; }
  else if (flushing) { cls = 'is-sync'; html = '<i class="bi bi-arrow-repeat me-1"></i>Synchronisation…'; }
  else if (failed) { cls = 'is-fail'; html = `<i class="bi bi-exclamation-triangle me-1"></i>${failed} à vérifier`; }
  else if (pending) { cls = 'is-wait'; html = `<i class="bi bi-cloud-arrow-up me-1"></i>${pending} en attente`; }

  b.className = 'net-banner ' + cls + (html ? '' : ' d-none');
  b.innerHTML = html;

  const modal = document.getElementById('offlineModal');
  if (modal && modal.classList.contains('show')) renderOfflinePanel();
}

function renderOfflinePanel() {
  $('offlineStatus').textContent = (isOffline()
    ? 'Vous êtes hors ligne : ces opérations seront envoyées automatiquement au retour de la connexion.'
    : 'Connexion rétablie : les opérations sont envoyées automatiquement.')
    + (isOffline() && cacheInfo.getAppData ? ` Données affichées : copie de cet appareil du ${dateText(cacheInfo.getAppData)}.` : '');

  $('offlineList').innerHTML = OFFQ.length
    ? OFFQ.map(o => `
        <div class="offline-item ${o.status === 'failed' ? 'failed' : ''}">
          <div class="flex-grow-1">
            <div class="fw-semibold">${esc(o.label)}</div>
            <div class="small text-muted">${dateText(o.t)}</div>
            ${o.status === 'failed' ? `<div class="small text-danger">Refusée par le serveur : ${esc(o.error || '')}</div>` : ''}
          </div>
          <div class="d-flex gap-1">
            ${o.status === 'failed' ? `<button type="button" class="btn btn-outline-primary action-btn" data-off-retry="${esc(o.id)}">Réessayer</button>` : ''}
            <button type="button" class="btn btn-outline-danger action-btn" data-off-del="${esc(o.id)}">Supprimer</button>
          </div>
        </div>`).join('')
    : '<div class="text-muted text-center py-3">Aucune opération en attente.</div>';
}

$('netBanner').addEventListener('click', () => { renderOfflinePanel(); showModal('offlineModal'); });

$('offlineSyncBtn').addEventListener('click', () => {
  OFFQ.forEach(o => { if (o.status === 'failed') o.status = 'pending'; });
  offqSave();
  updateNetBanner();
  flushQueue().then(changed => (changed ? refresh() : syncCheck(true)));
});

$('offlineList').addEventListener('click', e => {
  const del = e.target.closest('[data-off-del]');
  const retry = e.target.closest('[data-off-retry]');

  if (retry) {
    const op = OFFQ.find(o => o.id === retry.dataset.offRetry);
    if (op) { op.status = 'pending'; delete op.error; offqSave(); updateNetBanner(); flushQueue().then(c => c && refresh()); }
    return;
  }

  if (del) {
    const id = del.dataset.offDel;

    confirmRun({
      title: 'Supprimer l’opération',
      message: 'Cette opération ne sera jamais envoyée au serveur : elle sera définitivement perdue. Continuer ?',
      yes: 'Supprimer',
      danger: true
    }, () => {
      OFFQ = OFFQ.filter(o => o.id !== id);
      offqSave();
      updateNetBanner();
      if (!isOffline()) refresh();
    });
  }
});

window.addEventListener('online', onBackOnline);
window.addEventListener('offline', () => { updateNetBanner(); updateLoginNote(); });

// Nouvel essai régulier tant que des opérations attendent
setInterval(() => {
  if (APP.token && !isOffline() && OFFQ.some(o => o.status !== 'failed')) flushQueue().then(c => c && refresh());
  else if (!APP.token && APP.offlineSession && !isOffline()) onBackOnline();
}, 20000);


/**
 * Bouton « occupé » : désactivé + spinner pendant l'appel au serveur,
 * ce qui évite aussi les doubles clics (double enregistrement).
 */
function setBusy(btn, on) {
  if (!btn) return;

  if (on) {
    if (btn.dataset.busy === '1') return;

    btn.dataset.busy = '1';
    btn.dataset.html = btn.innerHTML;

    const label = btn.dataset.busyLabel ||
      (btn.classList.contains('action-btn') ? btn.textContent.trim() : 'Enregistrement…');

    btn.innerHTML =
      '<span class="spinner-border spinner-border-sm me-2" role="status" aria-hidden="true"></span>' +
      esc(label);
    btn.disabled = true;
  } else if (btn.dataset.busy === '1') {
    btn.innerHTML = btn.dataset.html;
    btn.disabled = false;
    delete btn.dataset.busy;
    delete btn.dataset.html;
  }
}

/** Bouton qui a déclenché l'envoi du formulaire. */
function submitBtn(e, formId) {
  return e.submitter ||
    document.querySelector(`button[type="submit"][form="${formId}"]`) ||
    document.querySelector(`#${formId} button[type="submit"], #${formId} button:not([type])`);
}

/** Lance l'action, garde le bouton en attente jusqu'à la fin du rechargement des données. */
function runAction(promise, after, btn) {
  setBusy(btn, true);

  return promise
    .then(r => {
      toast(r.message || 'Terminé.');
      if (after) after(r);
      return refresh();
    })
    .catch(e => { if (!handleSessionError(e)) toast(e.message, true); })
    .finally(() => setBusy(btn, false));
}

/** Session expirée : retour à la connexion. Renvoie true si l'erreur a été traitée. */
function handleSessionError(e) {
  if (/Session expirée|reconnecter/i.test(e.message)) {
    APP.token = null;
    APP.offlineSession = false;
    showLogin(OFFQ.length
      ? `Session expirée. Reconnectez-vous (avec Internet) pour envoyer vos ${OFFQ.length} opération(s) en attente.`
      : undefined);
    return true;
  }
  return false;
}

/* ===== Boîte de dialogue de confirmation (Oui / Non) ===== */
let confirmResolve = null;

// Montant total quand la boîte demande aussi l'avance versée (validation d'une proforma), sinon null
let confirmAdvanceTotal = null;
let confirmAdvanceMin = 0;

function askConfirm({ title = 'Confirmation', message = '', yes = 'Oui', no = 'Non', danger = false,
  advanceTotal = null, advanceValue = 0, payModeValue = '', advanceMin = 0 } = {}) {
  if (confirmResolve) closeConfirm(false);

  return new Promise(resolve => {
    confirmResolve = resolve;
    confirmAdvanceTotal = advanceTotal;
    confirmAdvanceMin = advanceMin;
    $('confirmAdvanceHint').textContent = advanceMin > 0
      ? `Avance minimale exigée : ${money(advanceMin)} (${INVOICE_MIN_ADVANCE_PCT} % du total).`
      : '';

    $('confirmExtra').classList.toggle('d-none', advanceTotal === null);
    $('confirmError').classList.add('d-none');

    if (advanceTotal !== null) {
      fillPayModes();
      if (payModeValue) $('confirmPayMode').value = payModeValue;
      $('confirmAdvance').max = advanceTotal;
      $('confirmAdvance').value = advanceValue || 0;
      syncConfirmPay(false);
    }

    $('confirmTitle').textContent = title;
    $('confirmMessage').textContent = message;
    $('confirmYes').textContent = yes;
    $('confirmNo').textContent = no;
    $('confirmYes').className = 'btn ' + (danger ? 'btn-danger' : 'btn-primary');
    $('confirmIcon').className = 'stat-icon ' + (danger ? 'ic-red' : 'ic-orange');
    $('confirmIcon').innerHTML = '<i class="bi ' + (danger ? 'bi-exclamation-triangle' : 'bi-question-lg') + '"></i>';
    $('confirmOverlay').classList.remove('d-none');

    // Action risquée : le focus est sur « Non » pour éviter une validation accidentelle
    (advanceTotal !== null ? $('confirmAdvance') : danger ? $('confirmNo') : $('confirmYes')).focus();
  });
}

function closeConfirm(result) {
  if (!confirmResolve) return;

  const done = confirmResolve;
  confirmResolve = null;
  confirmAdvanceTotal = null;
  $('confirmOverlay').classList.add('d-none');
  done(result);
}

/** Demande confirmation, puis lance l'action seulement si l'utilisateur répond « Oui ». */
function confirmRun(opts, start) {
  return askConfirm(opts).then(ok => { if (ok) return start(); });
}

/** Synchronise le champ d'avance, la case « Tout payé » et le choix du mode de paiement. */
function syncConfirmPay(fromCheck) {
  const total = confirmAdvanceTotal || 0;

  if (fromCheck) $('confirmAdvance').value = $('confirmPayAll').checked ? total : 0;
  else $('confirmPayAll').checked = total > 0 && Number($('confirmAdvance').value) >= total;

  $('confirmPayModeBox').classList.toggle('d-none', !(Number($('confirmAdvance').value) > 0));
  $('confirmError').classList.add('d-none');
}

/** Avance et mode de paiement saisis dans la boîte de confirmation (à lire après « Oui »). */
function confirmAdvanceResult() {
  const advance = Math.max(0, Number($('confirmAdvance').value) || 0);

  return { advance, payMode: advance > 0 ? $('confirmPayMode').value : '' };
}

$('confirmPayAll').addEventListener('change', () => syncConfirmPay(true));
$('confirmAdvance').addEventListener('input', () => syncConfirmPay(false));
$('confirmAdvance').addEventListener('keydown', e => {
  if (e.key === 'Enter') { e.preventDefault(); $('confirmYes').click(); }
});

$('confirmYes').addEventListener('click', () => {
  if (confirmAdvanceTotal !== null) {
    const advance = Number($('confirmAdvance').value) || 0;
    let error = '';

    if (!Number.isFinite(advance) || advance < 0 || advance > confirmAdvanceTotal) {
      error = `L’avance doit être comprise entre 0 et ${money(confirmAdvanceTotal)}.`;
    } else if (advance < confirmAdvanceMin) {
      error = `Avance insuffisante : au moins ${money(confirmAdvanceMin)} (${INVOICE_MIN_ADVANCE_PCT} % du total) pour valider la facture.`;
    } else if (advance > 0 && !$('confirmPayMode').value) {
      error = 'Choisissez le mode de paiement de l’avance.';
    }

    if (error) {
      $('confirmError').textContent = error;
      $('confirmError').classList.remove('d-none');
      return;
    }
  }

  closeConfirm(true);
});
$('confirmNo').addEventListener('click', () => closeConfirm(false));
$('confirmOverlay').addEventListener('click', e => { if (e.target === $('confirmOverlay')) closeConfirm(false); });

// Empêche une fenêtre modale ouverte derrière de reprendre le focus
$('confirmOverlay').addEventListener('focusin', e => e.stopPropagation());

document.addEventListener('keydown', e => {
  if (!confirmResolve) return;

  if (e.key === 'Escape') {
    e.preventDefault();
    e.stopPropagation();
    closeConfirm(false);
  } else if (e.key === 'Tab') {
    // Le focus reste dans la boîte de confirmation
    const btns = confirmAdvanceTotal !== null
      ? [$('confirmAdvance'), $('confirmPayAll'),
         ...($('confirmPayModeBox').classList.contains('d-none') ? [] : [$('confirmPayMode')]),
         $('confirmNo'), $('confirmYes')]
      : [$('confirmNo'), $('confirmYes')];
    const i = btns.indexOf(document.activeElement);

    e.preventDefault();
    btns[(i + (e.shiftKey ? -1 : 1) + btns.length) % btns.length].focus();
  }
}, true);

function activeProducts() {
  return APP.products.filter(p => p.active);
}

/** Minuscules sans accents, pour une recherche tolérante. */
const NORM_CACHE = new Map();

const norm = s => {
  s = String(s ?? '');

  let v = NORM_CACHE.get(s);

  if (v === undefined) {
    v = s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();

    if (NORM_CACHE.size > 8000) NORM_CACHE.clear();
    NORM_CACHE.set(s, v);
  }

  return v;
};

/** Attend la fin de la frappe avant d'exécuter (évite de refaire le tableau à chaque lettre). */
function debounce(fn, ms = 150) {
  let t;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}

/** Vrai si chaque mot saisi se trouve dans le texte (ordre libre). */
function matchesSearch(text, query) {
  const terms = norm(query).split(/\s+/).filter(Boolean);
  if (!terms.length) return true;
  const hay = norm(text);
  return terms.every(t => hay.includes(t));
}

function productLabel(p, lineColor) {
  const parts = [p.category || 'Tee-shirt', p.model, lineColor || p.color, p.size].filter(Boolean);
  return `${parts.join(' — ')} (${money(p.price)})`;
}

/** Cellule de tableau : « — » quand la valeur est vide (ex. Tasse sans couleur). */
const cell = v => v ? esc(v) : '<span class="text-muted">—</span>';

function productSearchText(p) {
  return `${p.category || 'Tee-shirt'} ${p.model} ${p.color} ${p.size}`;
}

/**
 * Remplit une liste de produits ; si un champ « <id>Search » existe,
 * la liste est filtrée par ce que l'utilisateur y tape.
 */
function fillProductSelect(id, selected) {
  const el = $(id);
  if (!el) return;

  const current = selected !== undefined ? selected : el.value;
  const query = $(id + 'Search') ? $(id + 'Search').value : '';
  const list = activeProducts().filter(p => matchesSearch(productSearchText(p), query));

  el.innerHTML = list.length
    ? list.map(p => `<option value="${esc(p.id)}">${esc(productLabel(p) + (id === 'invoiceProduct' ? ' · Stock : ' + stockOf(p.id) : ''))}</option>`).join('')
    : '<option value="">Aucun résultat</option>';

  // On conserve le choix en cours s'il existe, sinon le premier produit de la liste
  el.value = list.some(p => p.id === current) ? current : (list[0] ? list[0].id : '');

  if (id === 'invoiceProduct') updateInvoiceArticle();
  if (id === 'entryProduct' || id === 'exitProduct') updateMovementHint(id);
}

/** Affiche le stock actuel juste sous la liste de produits (entrée / sortie). */
function updateMovementHint(id) {
  const hint = $(id.replace('Product', 'StockHint'));
  if (!hint) return;

  const p = (APP.stockReport || []).find(x => x.id === $(id).value);

  if (!p) { hint.innerHTML = ''; return; }

  const stock = Number(p.stock) || 0;

  hint.innerHTML = stock <= 0
    ? '<strong class="text-danger">Rupture de stock</strong>'
    : `Stock actuel : <strong class="${stock <= 5 ? 'text-danger' : 'text-success'}">${stock}</strong>`;
}

['entryProduct', 'exitProduct'].forEach(id => $(id).addEventListener('change', () => updateMovementHint(id)));

function fillCategories() {
  const el = $('productCategory');
  const current = el.value;
  const names = Object.keys(APP.categories || {});

  el.innerHTML = names
    .map(c => `<option value="${esc(c)}">${esc(c)}</option>`)
    .join('');

  if (current && names.includes(current)) el.value = current;
  updateCategoryFields();
}

/** Adapte la liste des tailles à la catégorie choisie (Casquette = Unique). */
function updateCategoryFields(selectedSize) {
  const rules = (APP.categories || {})[$('productCategory').value] || {};
  const sel = $('productSize');
  const hasList = Array.isArray(rules.sizes);
  const current = selectedSize !== undefined ? selectedSize : sel.value;

  // Couleur (ou Encre pour un cachet) : masquée pour une tasse
  $('productColorGroup').classList.toggle('d-none', !rules.colorLabel);
  $('productColorLabel').textContent = (rules.colorLabel || 'Couleur') + ' *';
  $('productColor').placeholder = 'Ex. Noir';
  $('productColor').required = !!rules.colorLabel;
  if (!rules.colorLabel) $('productColor').value = '';

  // Taille : liste déroulante (masquée si elle est unique, ex. Casquette)
  sel.innerHTML = hasList
    ? rules.sizes.map(s => `<option value="${esc(s)}">${esc(s)}</option>`).join('')
    : '';
  if (hasList && rules.sizes.includes(current)) sel.value = current;
  sel.required = hasList;
  $('productSizeGroup').classList.toggle('d-none', !hasList || rules.sizes.length === 1);

  // Mesure (cachet) : saisie libre
  const freeText = !!rules.sizeLabel && !hasList;
  $('productSizeTextGroup').classList.toggle('d-none', !freeText);
  $('productSizeTextLabel').textContent = (rules.sizeLabel || 'Mesure') + ' *';
  $('productSizeText').required = freeText;
  if (!freeText) $('productSizeText').value = '';
}

/** Valeur « Taille / Mesure » à envoyer selon la catégorie choisie. */
function productSizeValue() {
  const rules = (APP.categories || {})[$('productCategory').value] || {};

  if (!rules.sizeLabel) return '';
  return Array.isArray(rules.sizes)
    ? $('productSize').value
    : $('productSizeText').value.trim();
}

function renderAll() {
  $('userName').textContent = APP.user.name + ' · ' + APP.user.username;
  $('userRole').textContent = APP.user.role === 'ADMIN'
    ? 'ADMINISTRATEUR'
    : 'UTILISATEUR';

  document.querySelectorAll('.admin-only').forEach(el =>
    el.classList.toggle('d-none', APP.user.role !== 'ADMIN')
  );

  const report = APP.products.map(p => ({
    ...p,
    stock: p.initialStock + (APP.stockMap?.[p.id] || 0)
  }));

  renderStock(APP.stockReport || report);
  renderProducts(APP.stockReport || report);
  renderMovements();
  renderInvoices();
  renderClients();
  renderProformas();
  renderUsers();
  renderServices();
  fillServiceSelect();
  fillPayModes();

  ['entryProduct', 'exitProduct', 'invoiceProduct'].forEach(id =>
    fillProductSelect(id)
  );

  fillCategories();
  renderCart();
}

function renderStock(rows) {
  const q = $('stockSearch').value || '';

  const visible = rows.filter(p => matchesSearch(productSearchText(p), q));

  const pageRows = pageSlice('stock', visible);

  $('stockTable').innerHTML = pageRows.map(p => `
    <tr class="${p.stock <= 5 ? 'low-stock' : ''}">
      <td>${esc(p.category || 'Tee-shirt')}</td>
      <td>${esc(p.model)}</td>
      <td>${cell(p.color)}</td>
      <td>${cell(p.size)}</td>
      <td>${money(p.price)}</td>
      <td>${p.initialStock}</td>
      <td><strong>${p.stock}</strong>${p.ordered ? ` <span class="badge text-bg-warning ms-1" title="Quantité commandée par des clients et pas encore livrée">${p.ordered} en commande</span>` : ''}</td>
      <td>
        ${p.stock <= 5
          ? '<span class="badge text-bg-danger">Stock bas</span>'
          : '<span class="badge badge-soft">Disponible</span>'}
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="8" class="text-center text-muted py-3">Aucun produit</td></tr>';
  renderPager('stock', visible.length);

  $('statProducts').textContent = rows.filter(p => p.active).length;
  $('statStock').textContent = rows.reduce(
    (s, p) => s + (p.active ? p.stock : 0), 0
  );
  $('statInvoices').textContent = APP.invoices.length;
  $('statLow').textContent = rows.filter(p => p.active && p.stock <= 5).length;
}

function renderProducts(rows) {
  const q = $('productSearch') ? $('productSearch').value : '';
  const visible = rows.filter(p => matchesSearch(
    `${productSearchText(p)} ${p.active ? 'actif oui' : 'inactif non'}`, q
  ));

  $('productTable').innerHTML = pageSlice('product', visible).map(p => `
    <tr>
      <td>${esc(p.category || 'Tee-shirt')}</td>
      <td>${esc(p.model)}</td>
      <td>${cell(p.color)}</td>
      <td>${cell(p.size)}</td>
      <td>${money(p.price)}</td>
      <td>${p.stock}</td>
      <td>${p.active ? 'Oui' : 'Non'}</td>
      <td class="text-nowrap">
        <button class="btn btn-outline-primary action-btn"
          onclick="editProduct('${esc(p.id)}')">Modifier</button>
        <button class="btn btn-outline-secondary action-btn"
          onclick="toggleProduct('${esc(p.id)}',${!p.active},this)">
          ${p.active ? 'Désactiver' : 'Activer'}
        </button>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="8" class="text-center text-muted py-3">Aucun produit correspondant</td></tr>';
  renderPager('product', visible.length);
}

function renderMovements() {
  const q = $('movementSearch') ? $('movementSearch').value : '';
  const byId = {};
  APP.products.forEach(p => { byId[p.id] = p; });

  const rows = APP.movements.filter(r => matchesSearch(
    [
      dateText(r[1]), r[2], byId[r[3]]?.category || 'Tee-shirt',
      r[4], r[5], r[6], r[7], r[8], r[9], r[10]
    ].join(' '), q
  ));

  $('movementTable').innerHTML = pageSlice('movement', rows).map(r => `
    <tr>
      <td>${dateText(r[1])}</td>
      <td>
        <span class="badge ${r[2] === 'ENTREE' ? 'text-bg-success' : 'text-bg-primary'}">
          ${esc(r[2])}
        </span>
      </td>
      <td>${esc([r[4], r[5], r[6]].filter(Boolean).join(' · '))}</td>
      <td>${r[7]}</td>
      <td>${esc(r[8])}</td>
      <td>${esc(r[9])}</td>
      <td>${esc(r[10])}</td>
    </tr>
  `).join('') ||
    '<tr><td colspan="7" class="text-center text-muted py-3">Aucun mouvement correspondant</td></tr>';
  renderPager('movement', rows.length);
}

/** Recherche dynamique dans les colonnes de l'historique des factures. */
/** Facture d'un client abonné, ni annulée ni soldée (colonne 18 = identifiant du client). */
/** Ligne d'une facture : liste des factures récentes, sinon factures non soldées des clients abonnés. */
const findInvoiceRow = id => (APP.invoices || []).find(x => String(x[0]) === String(id)) ||
  (APP.clientInvoices || []).find(x => String(x[0]) === String(id));

const heldForClient = r => !!r[17] && r[5] !== 'ANNULEE' && invoiceRemaining(r) > 0;

/** Reste à payer d'une ligne de facture (r = ligne du tableau Factures). */
function invoiceRemaining(r) {
  return r[9] === '' || r[9] == null
    ? Math.max(0, (Number(r[4]) || 0) - (Number(r[8]) || 0))
    : Number(r[9]) || 0;
}

/** Remplit les listes « mode de paiement » (facture, encaissement, livraison). */
function fillPayModes() {
  const modes = APP.paymentModes || [];

  ['invoicePayMode', 'paymentMode', 'deliverPayMode', 'confirmPayMode', 'clientPayMode'].forEach(id => {
    const el = $(id);
    const current = el.value;

    el.innerHTML = modes.map(m => `<option value="${esc(m)}">${esc(m)}</option>`).join('');
    el.value = modes.includes(current) ? current : (modes[0] || '');
  });
}

/** Repère affiché dans le statut : BC (bon de commande), BL (bon de livraison) ou FP (facture provisoire). */
function invoiceMark(r) {
  if (r[5] === 'ANNULEE') return null;
  if (r[5] === 'COMMANDE') return { code: 'BC', label: 'Bon de commande', cls: 'text-bg-warning' };

  const remaining = invoiceRemaining(r);

  if (remaining > 0 && r[15]) return { code: 'BL', label: 'Bon de livraison', cls: 'text-bg-primary' };
  if (remaining > 0 && (Number(r[8]) > 0 || r[17])) return { code: 'FP', label: 'Facture provisoire', cls: 'text-bg-info' };
  return null;
}

function renderInvoices() {
  const search = $('invoiceSearch');
  const q = search ? search.value.trim().toLowerCase() : '';

  // Facture d'un client abonné non soldée : elle reste dans « Clients abonnés » jusqu'au règlement complet
  const rows = (APP.invoices || []).filter(r => !heldForClient(r)).filter(r =>
    [
      r[0], dateText(r[1]), r[2], r[3], r[4], r[5],
      r[6], r[7], r[8], r[9], r[10], (invoiceMark(r) || {}).code || ''
    ].join(' ').toLowerCase().includes(q)
  );

  $('invoiceTable').innerHTML = pageSlice('invoice', rows).map(r => `
    <tr>
      <td>${esc(r[0])}</td>
      <td>${dateText(r[1])}</td>
      <td>${esc(r[2])}</td>
      <td>${money(r[4])}</td>
      <td>${r[5] === 'ANNULEE' ? '<span class="text-muted">—</span>' : (invoiceRemaining(r) > 0 ? `<strong class="text-danger">${money(invoiceRemaining(r))}</strong>` : '<span class="text-success">Soldé</span>')}</td>
      <td>
        ${(() => {
          const m = invoiceMark(r);
          return m
            ? `<span class="badge ${m.cls}" title="${m.label}">${m.code}</span>`
            : `<span class="badge ${r[5] === 'ANNULEE' ? 'text-bg-secondary' : 'text-bg-success'}">${esc(r[5])}</span>`;
        })()}
        ${r[11] ? '<span class="badge text-bg-info ms-1">Modifiée</span>' : ''}
      </td>
      <td>
        <button type="button" class="btn btn-outline-secondary action-btn row-actions-toggle"
          aria-expanded="${APP.openInvoiceActions === r[0] ? 'true' : 'false'}"
          onclick="toggleInvoiceActions('${esc(r[0])}', this)">Actions <i class="bi bi-chevron-${APP.openInvoiceActions === r[0] ? 'up' : 'down'} ms-1"></i></button>
        <div class="row-actions ${APP.openInvoiceActions === r[0] ? '' : 'd-none'}">
        <button class="btn btn-outline-primary action-btn"
          onclick="showInvoice('${esc(r[0])}')">Voir</button>
        ${r[5] !== 'ANNULEE' && invoiceRemaining(r) > 0
          ? `<button class="btn btn-outline-success action-btn"
              onclick="openPaymentUI('${esc(r[0])}')">Encaisser</button>`
          : ''}
        ${r[5] === 'COMMANDE'
          ? `<button class="btn btn-outline-success action-btn"
              onclick="deliverOrderUI('${esc(r[0])}')">Livrer</button>`
          : ''}
        ${r[5] === 'VALIDEE' && invoiceRemaining(r) > 0
          ? `<button class="btn btn-outline-primary action-btn"
              onclick="deliveryNoteUI('${esc(r[0])}', this)" title="Bon de livraison (sans prix)">BL</button>`
          : ''}
        ${r[5] !== 'ANNULEE'
          ? `<button class="btn btn-outline-secondary action-btn"
              onclick="editInvoice('${esc(r[0])}',this)">Modifier</button>`
          : ''}
        ${APP.user.role === 'ADMIN' && r[5] !== 'ANNULEE'
          ? `<button class="btn btn-outline-danger action-btn"
              onclick="cancelInvoiceUI('${esc(r[0])}')">Annuler</button>`
          : ''}
        </div>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="7" class="text-center text-muted">Aucune facture correspondante</td></tr>';
  renderPager('invoice', rows.length);
}

/* ===== Clients abonnés (administrateur) ===== */
const clientDebts = id => (APP.clientInvoices || [])
  .filter(r => String(r[17]) === String(id))
  .sort((a, b) => String(a[1]).localeCompare(String(b[1])));

function renderClients() {
  const body = $('clientTable');
  if (!body) return;

  const q = $('clientSearch').value || '';
  const isAdmin = APP.user.role === 'ADMIN';

  const rows = (APP.clients || [])
    .filter(c => matchesSearch([c[1], c[2], c[3]].join(' '), q))
    .sort((a, b) => String(a[1]).localeCompare(String(b[1]), 'fr', { sensitivity: 'base' }));

  body.innerHTML = pageSlice('client', rows).map(c => {
    const debts = clientDebts(c[0]);
    const due = debts.reduce((s, r) => s + invoiceRemaining(r), 0);
    const open = APP.openClientId === c[0];
    const id = esc(c[0]);

    const main = `
      <tr>
        <td><strong>${esc(c[1])}</strong></td>
        <td>${esc(c[2])}</td>
        <td>${cell(c[3])}</td>
        <td>${due > 0
          ? `<strong class="text-danger">${money(due)}</strong> <span class="badge text-bg-warning">${debts.length} facture(s)</span>`
          : '<span class="text-success">Soldé</span>'}</td>
        <td>
          <div class="d-flex flex-wrap gap-1">
            <button type="button" class="btn btn-primary action-btn" onclick="newInvoiceForClient('${id}')"><i class="bi bi-receipt me-1"></i>Nouvelle facture</button>
            <button type="button" class="btn btn-outline-primary action-btn" aria-expanded="${open}" onclick="toggleClientInvoices('${id}')">Factures <i class="bi bi-chevron-${open ? 'up' : 'down'} ms-1"></i></button>
            ${isAdmin ? `<button type="button" class="btn btn-outline-secondary action-btn" onclick="openClientModal('${id}')">Modifier</button>
            <button type="button" class="btn btn-outline-danger action-btn" onclick="deleteClientUI('${id}')">Supprimer</button>` : ''}
          </div>
        </td>
      </tr>`;

    if (!open) return main;

    const sub = debts.length
      ? `<div class="table-responsive"><table class="table table-sm align-middle mb-0">
          <thead><tr><th>N° facture</th><th>Date</th><th>Total</th><th>Déjà versé</th><th>Reste</th><th>Statut</th><th></th></tr></thead>
          <tbody>${debts.map(r => {
            const m = invoiceMark(r);
            const rid = esc(r[0]);

            return `<tr>
              <td>${rid}</td>
              <td>${dateText(r[1])}</td>
              <td>${money(r[4])}</td>
              <td>${money(Number(r[8]) || 0)}</td>
              <td><strong class="text-danger">${money(invoiceRemaining(r))}</strong></td>
              <td>${m ? `<span class="badge ${m.cls}" title="${m.label}">${m.code}</span>` : `<span class="badge text-bg-success">${esc(r[5])}</span>`}</td>
              <td class="text-end">
                <div class="d-flex flex-wrap gap-1 justify-content-end">
                  <button type="button" class="btn btn-outline-primary action-btn" onclick="showInvoice('${rid}')">Voir</button>
                  <button type="button" class="btn btn-outline-success action-btn" onclick="openPaymentUI('${rid}')">Encaisser</button>
                  ${r[5] === 'VALIDEE' ? `<button type="button" class="btn btn-outline-primary action-btn" onclick="deliveryNoteUI('${rid}', this)" title="Bon de livraison (sans prix)">BL</button>` : ''}
                  ${r[5] === 'COMMANDE' ? `<button type="button" class="btn btn-outline-success action-btn" onclick="deliverOrderUI('${rid}')">Livrer</button>` : ''}
                  ${isAdmin ? `<button type="button" class="btn btn-outline-danger action-btn" onclick="cancelInvoiceUI('${rid}')">Annuler</button>` : ''}
                </div>
              </td>
            </tr>`;
          }).join('')}</tbody></table></div>`
      : '<div class="text-muted small">Aucune facture en attente de paiement.</div>';

    return main + `
      <tr class="client-sub-row"><td colspan="5">
        <div class="client-sub">
          <div class="d-flex flex-wrap justify-content-between align-items-center gap-2 mb-2">
            <strong>Factures non soldées — ${esc(c[1])}</strong>
            ${debts.length ? `<button type="button" class="btn btn-success btn-sm" onclick="openClientPay('${id}')"><i class="bi bi-cash-stack me-1"></i>Encaisser tout (${money(due)})</button>` : ''}
          </div>
          ${sub}
        </div>
      </td></tr>`;
  }).join('') ||
    '<tr><td colspan="5" class="text-center text-muted py-3">Aucun client abonné</td></tr>';

  renderPager('client', rows.length);
}

function toggleClientInvoices(id) {
  APP.openClientId = APP.openClientId === id ? null : id;
  renderClients();
}

function openClientModal(id) {
  if (APP.user.role !== 'ADMIN') return;

  const c = id ? (APP.clients || []).find(x => String(x[0]) === String(id)) : null;

  $('clientForm').reset();
  $('clientId').value = c ? c[0] : '';
  $('clientName').value = c ? c[1] : '';
  $('clientPhone').value = c ? String(c[2] || '').replace(/\D/g, '') : '';
  $('clientAddress').value = c ? (c[3] || '') : '';
  $('clientFormTitle').textContent = c ? 'Modifier le client abonné' : 'Ajouter un client abonné';

  showModal('clientModal');
  setTimeout(() => $('clientName').focus(), 350);
}

function deleteClientUI(id) {
  if (APP.user.role !== 'ADMIN') return;

  const c = (APP.clients || []).find(x => String(x[0]) === String(id));
  if (!c) return;

  confirmRun({
    title: 'Supprimer le client abonné',
    message: `Supprimer définitivement « ${c[1]} » (${c[2]}) de la liste des clients abonnés ?`,
    yes: 'Supprimer',
    danger: true
  }, () => runAction(server('deleteClient', id), () => {
    if (APP.openClientId === id) APP.openClientId = null;
  }));
}

/** Ouvre « Nouvelle facture » avec le nom et le téléphone du client abonné (verrouillés). */
function newInvoiceForClient(id) {
  const c = (APP.clients || []).find(x => String(x[0]) === String(id));
  if (!c) return;

  resetInvoiceForm();
  setInvoiceClientMode({ id: c[0], name: c[1], phone: c[2] });
  $('client').value = c[1];
  $('phone').value = c[2];

  fillProductSelect('invoiceProduct');
  fillServiceSelect();
  updateInvoiceTotals();
  showModal('invoiceModal');
}

function openClientPay(id) {
  const c = (APP.clients || []).find(x => String(x[0]) === String(id));
  const debts = clientDebts(id);
  if (!c || !debts.length) return;

  $('clientPayId').value = id;
  $('clientPayName').textContent = c[1];
  $('clientPayCount').textContent = debts.length;
  $('clientPayTotal').textContent = money(debts.reduce((s, r) => s + invoiceRemaining(r), 0));
  $('clientPayNote').value = '';
  showModal('clientPayModal');
}

$('clientSearch').addEventListener('input', debounce(() => { resetPage('client'); renderClients(); }));

// Le téléphone n'accepte que des chiffres (saisie et collage)
$('clientPhone').addEventListener('input', e => {
  const v = e.target.value.replace(/\D/g, '');
  if (v !== e.target.value) e.target.value = v;
});

$('clientForm').addEventListener('submit', e => {
  e.preventDefault();

  const id = $('clientId').value;

  if (!/^\d+$/.test($('clientPhone').value)) {
    toast('Le téléphone ne doit contenir que des chiffres.', true);
    $('clientPhone').focus();
    return;
  }

  runAction(server('saveClient', {
    id,
    name: $('clientName').value,
    phone: $('clientPhone').value,
    address: $('clientAddress').value
  }), () => hideModal('clientModal'), submitBtn(e, 'clientForm'));
});

$('clientPayForm').addEventListener('submit', e => {
  e.preventDefault();

  const id = $('clientPayId').value;
  const mode = $('clientPayMode').value;
  const btn = submitBtn(e, 'clientPayForm');

  confirmRun({
    title: 'Confirmer l’encaissement total',
    message: `Encaisser ${$('clientPayTotal').textContent} (${mode}) sur ${$('clientPayCount').textContent} facture(s) de « ${$('clientPayName').textContent} » ?`
  }, () => runAction(
    server('payClientInvoices', id, mode, $('clientPayNote').value),
    () => hideModal('clientPayModal'),
    btn
  ));
});

/**
 * Bon de livraison (BL) d'une facture non soldée : aperçu sans prix (désignation et quantité),
 * daté du jour de la sortie, avec signatures du client et du responsable.
 * Le premier BL est enregistré (repère « BL » dans la liste) ; les suivants s'ouvrent directement.
 */
function deliveryNoteUI(id, btn) {
  const row = findInvoiceRow(id);

  if (row && row[15]) {
    showInvoice(id, false, 'bl');
    return;
  }

  confirmRun({
    title: 'Bon de livraison',
    message: `Confirmer que les articles ou travaux de la facture ${id} sont livrés alors que le paiement n’est pas encore réglé ?\nLe bon de livraison (BL, sans prix) sera enregistré et affiché.`,
    yes: 'Oui, créer le BL',
    no: 'Non'
  }, () => runAction(server('createDeliveryNote', id), () => setTimeout(() => showInvoice(id, false, 'bl'), 250), btn));
}

/** Déplie (ou replie) les boutons d'opération d'une facture ; une seule ligne ouverte à la fois. */
function toggleInvoiceActions(id, btn) {
  const opening = btn.getAttribute('aria-expanded') !== 'true';

  document.querySelectorAll('#invoiceTable .row-actions').forEach(b => b.classList.add('d-none'));
  document.querySelectorAll('#invoiceTable .row-actions-toggle').forEach(b => {
    b.setAttribute('aria-expanded', 'false');
    b.querySelector('i').className = 'bi bi-chevron-down ms-1';
  });

  APP.openInvoiceActions = null;

  if (opening) {
    btn.closest('td').querySelector('.row-actions').classList.remove('d-none');
    btn.setAttribute('aria-expanded', 'true');
    btn.querySelector('i').className = 'bi bi-chevron-up ms-1';
    APP.openInvoiceActions = id;
  }
}

/** Durée lisible : « 45 min » ou « 2 h 05 min ». */
function fmtDuration(min) {
  min = Math.max(0, Math.round(Number(min) || 0));
  if (min < 60) return `${min} min`;

  return `${Math.floor(min / 60)} h ${String(min % 60).padStart(2, '0')} min`;
}

/** Cellules « Connexion », « Dernière connexion » et « Temps de connexion » d'un simple utilisateur. */
function presenceCells(r) {
  const none = '<td class="text-muted">—</td>';

  if (String(r[2]).toUpperCase() !== 'USER') return none + none + none;

  const p = (APP.presence || {})[r[0]];
  if (!p) return none + none + none;

  const now = Date.now() + (APP.presenceSkew || 0);

  const status = p.online
    ? '<td><span class="dot dot-on me-1" title="Actuellement connecté"></span><span class="text-success fw-semibold">En ligne</span></td>'
    : '<td><span class="dot dot-off me-1" title="Non connecté"></span><span class="text-muted">Hors ligne</span></td>';

  const last = p.online && p.loginAt ? p.loginAt : p.lastLogin;
  const lastCell = `<td>${last ? esc(dateText(last)) : '<span class="text-muted">—</span>'}</td>`;

  const duration = p.online && p.loginAt
    ? `${fmtDuration((now - p.loginAt) / 60000)} <span class="text-muted small">(en cours)</span>`
    : p.lastSessionMin !== null && p.lastSessionMin !== undefined
      ? `${fmtDuration(p.lastSessionMin)} <span class="text-muted small">(dernière session)</span>`
      : '<span class="text-muted">—</span>';

  return status + lastCell + `<td>${duration}</td>`;
}

/** Récupère l'état de connexion des comptes (appel passif : ne prolonge pas la session de l'administrateur). */
function loadPresence() {
  if (!APP.token || !APP.user || APP.user.role !== 'ADMIN') return Promise.resolve();

  return server('getUsersPresence')
    .then(r => {
      const map = {};
      r.users.forEach(u => { map[u.username] = u; });

      APP.presence = map;
      APP.presenceSkew = r.now - Date.now();
      renderUsers();
    })
    .catch(handleSessionError);
}

function renderUsers() {
  if (APP.user.role !== 'ADMIN') return;

  $('userTable').innerHTML = pageSlice('user', APP.users).map(r => `
    <tr>
      <td>${esc(r[0])}</td>
      <td>${esc(r[1])}</td>
      <td>${esc(r[2])}</td>
      <td>${r[3] === true ? 'Oui' : 'Non'}</td>
      ${presenceCells(r)}
      <td>
        <button class="btn btn-outline-primary action-btn"
          onclick="editUser('${esc(r[0])}')">Modifier</button>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="8" class="text-center text-muted py-3">Aucun utilisateur</td></tr>';

  renderPager('user', APP.users.length);
}

/** Conversion côté navigateur pour actualiser le montant en direct. */
function amountWords(amount) {
  amount = Math.floor(Number(amount) || 0);
  if (amount === 0) return 'Zéro ariary';

  const u = [
    '', 'un', 'deux', 'trois', 'quatre', 'cinq', 'six', 'sept',
    'huit', 'neuf', 'dix', 'onze', 'douze', 'treize', 'quatorze',
    'quinze', 'seize', 'dix-sept', 'dix-huit', 'dix-neuf'
  ];

  function d2(n) {
    if (n < 20) return u[n];

    if (n < 70) {
      const d = Math.floor(n / 10);
      const r = n % 10;
      const names = ['', '', 'vingt', 'trente', 'quarante', 'cinquante', 'soixante'];

      return r === 0 ? names[d]
        : r === 1 ? names[d] + ' et un'
        : names[d] + '-' + u[r];
    }

    if (n < 80) return 'soixante-' + d2(n - 60);
    if (n === 80) return 'quatre-vingts';

    return 'quatre-vingt-' + d2(n - 80);
  }

  function d3(n) {
    if (n < 100) return d2(n);

    const c = Math.floor(n / 100);
    const r = n % 100;
    let t = c === 1 ? 'cent' : u[c] + ' cent';

    if (!r && c > 1) t += 's';
    if (r) t += ' ' + d2(r);

    return t;
  }

  function words(n) {
    if (n < 1000) return d3(n);

    if (n < 1e6) {
      const a = Math.floor(n / 1000);
      const r = n % 1000;

      return (a === 1 ? 'mille' : words(a) + ' mille') +
        (r ? ' ' + d3(r) : '');
    }

    if (n < 1e9) {
      const a = Math.floor(n / 1e6);
      const r = n % 1e6;

      return words(a) + ' million' + (a > 1 ? 's' : '') +
        (r ? ' ' + words(r) : '');
    }

    const a = Math.floor(n / 1e9);
    const r = n % 1e9;

    return words(a) + ' milliard' + (a > 1 ? 's' : '') +
      (r ? ' ' + words(r) : '');
  }

  return words(amount).trim() + ' ariary';
}

/** Met à jour le total, son écriture, l'avance et le reste à payer. */
/** Avance minimale exigée pour toute nouvelle facture : 30 % du total (arrondi à l'Ariary supérieur). */
const INVOICE_MIN_ADVANCE_PCT = 30;
const minAdvanceFor = total => total > 0 ? Math.ceil(total * INVOICE_MIN_ADVANCE_PCT / 100) : 0;

function updateInvoiceTotals() {
  updateProformaDirty();

  const total = APP.cart.reduce(
    (sum, i) => sum + Number(i.price) * Number(i.quantity), 0
  );

  // « Tout payé » : l'avance suit toujours le total
  if (APP.fullPaid) $('invoiceAdvance').value = total;

  const advance = Math.max(0, Number($('invoiceAdvance')?.value) || 0);

  // Avance minimale : uniquement pour une NOUVELLE facture (pas en modification ni pour une proforma)
  const minBox = $('invoiceAdvanceMin');

  if (minBox) {
    const isNew = !APP.editInvoice;
    const min = minAdvanceFor(total);

    const sub = !!APP.invoiceClient;

    minBox.textContent = sub
      ? 'Client abonné : aucune avance minimale exigée (la facture est validée même sans avance).'
      : (isNew && total > 0
        ? `Avance minimale exigée : ${money(min)} (${INVOICE_MIN_ADVANCE_PCT} % du total).`
        : '');
    minBox.classList.toggle('text-danger', !sub && isNew && total > 0 && advance < min);
  }

  $('invoiceTotal').textContent = money(total);
  $('invoiceTotalWords').textContent = amountWords(total);
  $('invoiceAdvanceDisplay').textContent = money(advance);
  $('invoiceRemaining').textContent = money(Math.max(0, total - advance));
}

/** Active ou désactive « Tout payé » (avance = total, reste = 0). */
function setFullPaid(on) {
  APP.fullPaid = on;

  $('payAllCheck').checked = on;

  if (!on) $('invoiceAdvance').value = 0;
  updateInvoiceTotals();
}

/** Modifie le prix unitaire de l'article dans le panier de la facture. */
function updateCartPrice(index, value) {
  const price = Number(value);

  if (!Number.isFinite(price) || price < 0) {
    toast('Prix unitaire invalide.', true);
    renderCart();
    return;
  }

  APP.cart[index].price = price;
  renderCart();
}

function renderCart() {
  $('invoiceCart').innerHTML = APP.cart.length
    ? `<div class="border rounded p-2">
        <div class="fw-semibold mb-2">Articles à facturer</div>
        ${APP.cart.map((i, n) => `
          <div class="py-2 border-bottom">
            <div class="small fw-semibold">${esc(i.label)}</div>
            <div class="row g-2 align-items-end mt-1">
              <div class="col-5">
                <label class="form-label small">Prix unitaire (Ar)</label>
                <input type="number" min="0" step="1"
                  class="form-control form-control-sm"
                  value="${Number(i.price) || 0}"
                  onchange="updateCartPrice(${n},this.value)">
              </div>
              <div class="col-2">
                <label class="form-label small">Qté</label>
                <div>${i.quantity}</div>
              </div>
              <div class="col-5 text-end">
                <div class="small text-muted">Sous-total</div>
                <strong>${money(i.price * i.quantity)}</strong>
                <button type="button" class="btn btn-sm btn-outline-danger ms-2"
                  onclick="removeCart(${n})">×</button>
              </div>
            </div>
          </div>
        `).join('')}
      </div>`
    : '<p class="small text-muted">Aucun article ajouté.</p>';

  updateInvoiceTotals();
  updateInvoiceArticle();
  updateOrderNotice();
}

function removeCart(i) {
  APP.cart.splice(i, 1);
  renderCart();
}

function editProduct(id) {
  const p = APP.products.find(x => x.id === id);
  if (!p) return;

  $('productId').value = p.id;
  $('productCategory').value = p.category || 'Tee-shirt';
  updateCategoryFields(p.size);
  $('productModel').value = p.model;
  $('productColor').value = p.color;
  $('productSizeText').value = p.size;
  $('productPrice').value = p.price;
  $('productInitial').value = p.initialStock;
  $('productFormTitle').textContent = 'Modifier un produit';

  showModal('productModal');
}

function resetProductForm() {
  $('productForm').reset();
  updateCategoryFields();
  $('productId').value = '';
  $('productInitial').value = 0;
  $('productFormTitle').textContent = 'Ajouter un produit';
}

function toggleProduct(id, active, btn) {
  const p = APP.products.find(x => x.id === id);
  const name = p ? [p.model, p.color, p.size].filter(Boolean).join(' - ') : id;

  confirmRun({
    title: active ? 'Activer le produit' : 'Désactiver le produit',
    message: `${active ? 'Activer' : 'Désactiver'} « ${name} » ?`,
    danger: !active
  }, () => runAction(server('setProductActive', id, active), null, btn));
}

/** Mémorise le format d'impression choisi (A4 ou ticket 80 mm) ; appelée depuis la fenêtre d'impression. */
function setPrintFormat(f) {
  APP.printFormat = f === '80' ? '80' : 'a4';
}

/** Affiche une facture imprimable avec prix, avance et reste à payer. */
function showInvoice(id, isProforma, mode) {
  const blMode = mode === 'bl';   // « bl » : bon de livraison (sans prix)

  server(isProforma ? 'getProformaDetails' : 'getInvoiceDetails', id).then(d => {
    if (blMode && (d.invoice.status !== 'VALIDEE' || !((Number(d.invoice.remaining) || 0) > 0))) {
      toast('Le bon de livraison n’est disponible que pour une facture non soldée.', true);
      return;
    }

    const w = window.open('', '_blank');

    if (!w) {
      toast('Autorisez les fenêtres pop-up pour afficher la facture.', true);
      return;
    }

    // Papier A4 : tableau Désignation / Qté / Prix unitaire / Sous-total
    const lines = d.lines.map(i => `
      <tr>
        <td>${esc([i.model, i.color, i.size].filter(Boolean).join(' - '))}</td>
        <td>${i.quantity}</td>
        <td>${money(i.price)}</td>
        <td>${money(i.subtotal)}</td>
      </tr>
    `).join('');

    // Ticket 80 mm : désignation sur une ligne, puis « quantité × prix » et sous-total
    const ticketLines = d.lines.map(i => `
      <tr class="it"><td colspan="2">${esc([i.model, i.color, i.size].filter(Boolean).join(' - '))}</td></tr>
      <tr class="qt"><td>${i.quantity} × ${money(i.price)}</td><td class="r">${money(i.subtotal)}</td></tr>
    `).join('');

    // Bon de livraison : désignation et quantité seulement (ni prix unitaire, ni total)
    const linesBl = d.lines.map(i => `
      <tr>
        <td>${esc([i.model, i.color, i.size].filter(Boolean).join(' - '))}</td>
        <td>${i.quantity}</td>
      </tr>
    `).join('');

    const ticketLinesBl = d.lines.map(i => `
      <tr class="it"><td>${esc([i.model, i.color, i.size].filter(Boolean).join(' - '))}</td><td class="r">${i.quantity}</td></tr>
    `).join('');

    // Responsable = compte de la dernière opération (modification / encaissement / livraison),
    // sinon le créateur ; la date de mise à jour est notée à côté.
    const respId = d.invoice.lastUser || d.invoice.user;
    const respName = d.invoice.lastUser ? d.invoice.lastUserName : d.invoice.userName;
    const responsable = (respName && respName !== respId ? `${respName} (${respId})` : (respId || '—')) +
      (d.invoice.lastUser ? ` — à jour le ${dateText(d.invoice.lastDate)}` : '');
    const lieu = "ANDABOLY TOLIARA";
    const activite = "Impression numérique - Offset ";
    const tel = "038 50 693 54";
    const mail = "mediapixel30@gmail.com";
    const nif = "4001296458";
    const stat = "58191 21 2021 0 01051";
    const total = Number(d.invoice.total) || 0;
    const remaining = Number(d.invoice.remaining) || 0;
    const advance = Number(d.invoice.advance) || 0;
    const proforma = d.invoice.status === 'PROFORMA';              // aucun numéro, aucun paiement
    const acquittee = !proforma && total > 0 && remaining <= 0;                  // entièrement payée
    const commande = d.invoice.status === 'COMMANDE';
    const avanceVersee = advance > 0 && remaining > 0;              // avance versée, solde restant
    // Entête : commande > stock non livrée → « BON DE COMMANDE » (même si elle est payée) ;
    // sinon acquittée → « FACTURE » ; avance versée avec solde → « FACTURE PROVISOIRE » ; sinon aucun titre
    // Bon de livraison : créé à la demande, articles/travaux livrés mais solde pas encore réglé
    const bl = blMode;
    // Responsable du bon de livraison = compte qui l'édite ; Ref BC : sous le responsable, séparée par une ligne vide
    const respBl = APP.user.name && APP.user.name !== APP.user.username ? `${APP.user.name} (${APP.user.username})` : APP.user.username;
    const respShown = bl ? respBl : responsable;
    const refBc = String(d.invoice.refBc || '').trim();
    const refBcHtml = refBc && !proforma ? `<br><br><b>Ref BC :</b> ${esc(refBc)}` : '';
    const bonCommande = commande;
    // Facture d'un client abonné sans avance : « FACTURE PROVISOIRE » jusqu'au règlement
    const abonneSansAvance = !!d.invoice.clientId && advance <= 0 && remaining > 0;
    const provisoire = commande || (!acquittee && (avanceVersee || abonneSansAvance));
    const entete = bl ? 'BON DE LIVRAISON' : proforma ? 'FACTURE PROFORMA' : bonCommande ? 'BON DE COMMANDE' : acquittee ? 'FACTURE' : provisoire ? 'FACTURE PROVISOIRE' : 'FACTURE';
    const noteEntete = proforma
      ? 'Document informatif'
      : bonCommande
      ? 'Document non valable comme facture définitive.'
      : bl ? 'Document non valable comme facture définitive.'
      : provisoire ? 'Document non valable comme facture définitive.' : '';
    const titrePage = entete ? entete.charAt(0) + entete.slice(1).toLowerCase() : 'Facture';

    // Dernier format choisi (A4 par défaut), conservé le temps de la session
    const fmt = APP.printFormat === '80' ? '80' : 'a4';
    const statusClass = proforma ? 'pro' : bonCommande ? 'cmd' : bl ? 'bl' : provisoire ? 'prov' : '';

    w.document.write(`<!doctype html>
      <html lang="fr">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1">
        <title>${titrePage}${proforma ? '' : ' ' + esc(d.invoice.id)}</title>
        <style id="pg">${fmt === '80' ? '@page{size:80mm auto;margin:0}' : '@page{size:A4;margin:14mm}'}</style>
        <style>
          *{box-sizing:border-box}
          html,body{margin:0;background:#fff}
          .a4only,.t80only{display:none}
          body.fmt-a4 .a4only,body.fmt-80 .t80only{display:block}

          /* Barre de choix du format (écran uniquement) */
          .bar{position:fixed;top:8px;right:8px;z-index:10;display:flex;gap:6px;align-items:center;padding:6px 8px;background:#fff;border:1px solid #ccc;border-radius:8px;font:13px Arial}
          .bar button{padding:6px 10px;font-size:13px;border:1px solid #bbb;border-radius:6px;background:#f6f6f6;cursor:pointer}
          .bar button.on{background:#e8531b;border-color:#e8531b;color:#fff}
          .bar .go{background:#18324d;border-color:#18324d;color:#fff}
          @media print{.bar{display:none}}

          /* ===== Papier A4 ===== */
          body.fmt-a4{font:14px Arial;color:#18324d}
          body.fmt-a4 h3{color:#e8531b}
          body.fmt-a4 table{width:100%;border-collapse:collapse;margin-top:25px}
          body.fmt-a4 td,body.fmt-a4 th{padding:10px;border:1px solid #ddd;text-align:left}
          body.fmt-a4 th{background:#fdf0ea}
          body.fmt-a4 .total{text-align:right;font-size:20px;margin-top:20px}
          body.fmt-a4.prov::before,body.fmt-a4.cmd::before,body.fmt-a4.pro::before,body.fmt-a4.bl::before{content:"PROVISOIRE";position:fixed;top:38%;left:6%;font-size:120px;font-weight:700;color:rgba(232,83,27,.09);transform:rotate(-25deg);z-index:-1;pointer-events:none}
          body.fmt-a4.cmd::before{content:"COMMANDE"}
          body.fmt-a4.pro::before{content:"PROFORMA"}
          body.fmt-a4.bl::before{content:"LIVRAISON"}
          @media screen{body.fmt-a4{padding:30px;padding-top:56px}}

          /* Bon de livraison : signatures en bas de page */
          body.fmt-a4 .sigs{display:flex;justify-content:space-between;gap:40px;margin-top:90px}
          body.fmt-a4 .sigs div{flex:1;text-align:center;border-top:1px solid #18324d;padding-top:6px;font-size:13px}
          body.fmt-80 .sign{margin-top:4mm;border-top:1px dashed #000;padding-top:2mm;font-size:11px}

          /* ===== Ticket thermique 80 mm : zone imprimable ≈ 72 mm, noir et blanc ===== */
          body.fmt-80{width:72mm;margin:0 auto;padding:4mm 0 6mm;font:12px/1.35 Arial,Helvetica,sans-serif;color:#000}
          body.fmt-80 .r{text-align:right}
          body.fmt-80 img.logo{display:block;margin:0 auto 2mm;max-width:46mm;height:auto;filter:grayscale(1) contrast(1.5)}
          body.fmt-80 .co{font-size:10.5px;text-align:center;margin-bottom:2mm}
          body.fmt-80 h3{margin:2mm 0 1mm;font-size:15px;text-align:center;letter-spacing:.04em;border-top:1px solid #000;border-bottom:1px solid #000;padding:1mm 0}
          body.fmt-80 .note{font-size:10px;text-align:center;margin:1mm 0 2mm}
          body.fmt-80 .info{font-size:11px;margin:2mm 0;border-top:1px dashed #000;padding-top:2mm;word-break:break-word}
          body.fmt-80 table{width:100%;border-collapse:collapse}
          body.fmt-80 th{font-size:10px;text-align:left;border-top:1px dashed #000;border-bottom:1px dashed #000;padding:1mm 0}
          body.fmt-80 td{padding:.4mm 0;vertical-align:top}
          body.fmt-80 tr.it td{padding-top:1.6mm;font-weight:700;word-break:break-word}
          body.fmt-80 tr.qt td{font-size:11px;padding-bottom:1mm}
          body.fmt-80 .tot{border-top:1px dashed #000;margin-top:2mm;padding-top:2mm}
          body.fmt-80 .tot .big{font-size:15px;font-weight:700;text-align:right}
          body.fmt-80 .tot p{margin:1mm 0;font-size:11px;text-align:right}
          body.fmt-80 .words{font-size:10.5px;text-align:right}
          body.fmt-80 .acq{text-align:center;font-weight:700;font-size:15px;letter-spacing:.1em;border:1.5px solid #000;padding:1mm;margin:2mm 0}
          body.fmt-80 .sign{margin-top:4mm;border-top:1px dashed #000;padding-top:2mm;font-size:11px}
          body.fmt-80 .foot{margin-top:3mm;border-top:1px dashed #000;padding-top:2mm;font-size:10px;word-break:break-word}
          @media screen{body.fmt-80{width:80mm;margin:56px auto 10px;padding:4mm 4mm 6mm;box-shadow:0 0 0 1px #ccc}}
        </style>
      </head>
      <body class="fmt-${fmt} ${statusClass}">
        <div class="bar">
          Format :
          <button type="button" data-f="a4">A4</button>
          <button type="button" data-f="80">Ticket 80 mm</button>
          <button type="button" class="go" id="printBtn">Imprimer</button>
        </div>

        <!-- ===== Papier A4 ===== -->
        <div class="a4only">
          <img src="${LOGO_URI}" alt="Media Pixel imprimerie" style="height:72px;display:block;margin-bottom:12px">
          ${entete ? `<h3 style="margin:0 0 4px">${entete}</h3>${noteEntete ? `<p style="font-size:13px;color:#b13a0c">${noteEntete}</p>` : ''}` : ''}

          <p>
            <b>  ${esc(lieu)}</b><br>
            <b>  ${esc(activite)}</b><br>
            <b>Tel : ${esc(tel)}</b><br>
            <b>Mail : ${esc(mail)}</b><br>
            <b>NIF : ${esc(nif)}</b><br>
            <b>Stat : ${esc(stat)}</b><br>
            <br>
            ${proforma ? '' : `<b>${bl ? 'Facture N°' : 'N°'} :</b> ${esc(d.invoice.id)}<br>`}
            <b>${bl ? 'Date de sortie' : 'Date'} :</b> ${dateText(bl ? Date.now() : d.invoice.date)}<br>
            <b>Client(e) :</b> ${esc(d.invoice.client)}<br>
            <b>Téléphone :</b> ${esc(d.invoice.phone || '—')}<br>
            <b>Responsable :</b> ${esc(respShown)}${refBcHtml}
          </p>
          <table>
            <thead>
              <tr>
                <th>Désignation</th>
                <th>Qté</th>${bl ? '' : '<th>Prix unitaire</th><th>Sous-total</th>'}
              </tr>
            </thead>
            <tbody>${bl ? linesBl : lines}</tbody>
          </table>
          <div class="total"${bl ? ' style="display:none"' : ''}>
            <b>Total : ${money(d.invoice.total)}</b>
            <p style="font-size:14px">
              Arrêté le présent total à :
              ${esc(d.invoice.totalWords || amountWords(d.invoice.total))}.
            </p>
            ${acquittee || proforma ? '' : `<p style="font-size:14px">Avance versée : ${money(advance)}</p>
            <p style="font-size:14px">Reste à payer : ${money(remaining)}</p>`}
            ${acquittee ? '<p style="font-size:16px;font-weight:700;color:#1f9d6b;letter-spacing:.05em">ACQUITTÉE</p>' : ''}
            ${d.invoice.payModes ? `<p style="font-size:14px;font-style:italic">Mode de paiement : ${esc(d.invoice.payModes)}</p>` : ''}
          </div>
          <p>${esc(d.invoice.notes || '')}</p>
          ${bl ? `<div class="sigs"><div>Signature du client</div><div>Signature du responsable<br><small>${esc(respBl)}</small></div></div>` : ''}
        </div>

        <!-- ===== Ticket thermique 80 mm ===== -->
        <div class="t80only">
          <img class="logo" src="${LOGO_URI}" alt="Media Pixel imprimerie">
          <div class="co">
            <b>${esc(lieu)}</b><br>
            ${esc(activite)}<br>
            Tel : ${esc(tel)}<br>
            ${esc(mail)}<br>
            NIF : ${esc(nif)}<br>
            Stat : ${esc(stat)}
          </div>
          ${entete ? `<h3>${entete}</h3>${noteEntete ? `<div class="note">${noteEntete}</div>` : ''}` : ''}
          <div class="info">
            ${proforma ? '' : `<b>${bl ? 'Facture N°' : 'N°'} :</b> ${esc(d.invoice.id)}<br>`}
            <b>${bl ? 'Date de sortie' : 'Date'} :</b> ${dateText(bl ? Date.now() : d.invoice.date)}<br>
            <b>Client(e) :</b> ${esc(d.invoice.client)}<br>
            <b>Téléphone :</b> ${esc(d.invoice.phone || '—')}<br>
            <b>Responsable :</b> ${esc(respShown)}${refBcHtml}
          </div>
          <table>
            <thead>
              <tr><th>Désignation</th><th class="r">${bl ? 'Qté' : 'Montant'}</th></tr>
            </thead>
            <tbody>${bl ? ticketLinesBl : ticketLines}</tbody>
          </table>
          <div class="tot"${bl ? ' style="display:none"' : ''}>
            <div class="big">Total : ${money(d.invoice.total)}</div>
            <div class="words">Arrêté à : ${esc(d.invoice.totalWords || amountWords(d.invoice.total))}.</div>
            ${acquittee || proforma ? '' : `<p>Avance versée : ${money(advance)}</p>
            <p>Reste à payer : ${money(remaining)}</p>`}
            ${acquittee ? '<div class="acq">ACQUITTÉE</div>' : ''}
            ${d.invoice.payModes ? `<p><i>Mode de paiement : ${esc(d.invoice.payModes)}</i></p>` : ''}
          </div>
          ${bl ? `<div class="sign">Signature du client :<br><br><br></div><div class="sign">Signature du responsable (${esc(respBl)}) :<br><br><br></div>` : ''}
          ${d.invoice.notes ? `<div class="foot">${esc(d.invoice.notes)}</div>` : ''}
        </div>

        <script>
          (function () {
            var body = document.body;
            var page = document.getElementById('pg');
            var buttons = document.querySelectorAll('[data-f]');

            function setFormat(f) {
              body.classList.remove('fmt-a4', 'fmt-80');
              body.classList.add(f === '80' ? 'fmt-80' : 'fmt-a4');
              page.textContent = f === '80' ? '@page{size:80mm auto;margin:0}' : '@page{size:A4;margin:14mm}';

              for (var i = 0; i < buttons.length; i++) {
                buttons[i].classList.toggle('on', buttons[i].getAttribute('data-f') === f);
              }

              try { window.opener.setPrintFormat(f); } catch (e) {}
            }

            for (var i = 0; i < buttons.length; i++) {
              buttons[i].addEventListener('click', function () { setFormat(this.getAttribute('data-f')); });
            }

            document.getElementById('printBtn').addEventListener('click', function () { window.print(); });
            setFormat('${fmt}');
          })();
        <\/script>
      </body>
      </html>`);

    w.document.close();
  }).catch(e => toast(e.message, true));
}

function openPaymentUI(id) {
  const r = findInvoiceRow(id);
  if (!r) return;

  const remaining = invoiceRemaining(r);

  $('paymentInvoiceId').value = id;
  $('paymentInvoiceLabel').textContent = id;
  $('paymentClient').textContent = r[2] || '';
  $('paymentTotal').textContent = money(r[4]);
  $('paymentPaid').textContent = money(Number(r[8]) || 0);
  $('paymentRemaining').textContent = money(remaining);
  $('paymentAmount').value = remaining;
  $('paymentAmount').max = remaining;
  $('paymentAllCheck').checked = true;
  $('paymentNote').value = '';
  showModal('paymentModal');
}

$('paymentAllCheck').addEventListener('change', e => {
  const r = findInvoiceRow($('paymentInvoiceId').value);
  if (e.target.checked && r) $('paymentAmount').value = invoiceRemaining(r);
});

$('paymentAmount').addEventListener('input', () => { $('paymentAllCheck').checked = false; });

$('paymentForm').addEventListener('submit', e => {
  e.preventDefault();

  const amount = Number($('paymentAmount').value);

  if (!Number.isInteger(amount) || amount < 1) {
    toast('Indiquez un montant valide.', true);
    return;
  }

  const btn = submitBtn(e, 'paymentForm');
  const invoiceId = $('paymentInvoiceId').value;
  const mode = $('paymentMode').value;

  confirmRun({
    title: 'Confirmer l’encaissement',
    message: `Encaisser ${money(amount)} (${mode}) sur la facture ${invoiceId} ?`
  }, () => runAction(
    server('addPayment', invoiceId, amount, mode, $('paymentNote').value),
    () => hideModal('paymentModal'),
    btn
  ));
});

/* ===== Dépense (tout utilisateur) ===== */
function openExpenseModal() {
  $('expenseForm').reset();
  showModal('expenseModal');
  setTimeout(() => $('expenseAmount').focus(), 350);
}

$('expenseForm').addEventListener('submit', e => {
  e.preventDefault();

  const amount = Number($('expenseAmount').value);
  const reason = $('expenseReason').value.trim();

  if (!Number.isInteger(amount) || amount < 1) {
    toast('Indiquez un montant valide (entier, en Ariary).', true);
    return;
  }
  if (!reason) {
    toast('Le motif est obligatoire.', true);
    return;
  }

  const btn = submitBtn(e, 'expenseForm');

  confirmRun({
    title: 'Confirmer la dépense',
    message: `Enregistrer une dépense de ${money(amount)} ?\nMotif : ${reason}\nElle sera déduite de l’encaissé du jour.`
  }, () => runAction(
    server('addExpense', { amount, reason }),
    () => hideModal('expenseModal'),
    btn
  ));
});

function deliverOrderUI(id) {
  const r = findInvoiceRow(id);
  const remaining = r ? invoiceRemaining(r) : 0;

  $('deliverInvoiceId').value = id;
  $('deliverInvoiceLabel').textContent = id;
  $('deliverRemaining').textContent = money(remaining);
  $('deliverPayAmount').value = remaining;
  $('deliverPayAmount').max = remaining;
  $('deliverPayGroup').classList.toggle('d-none', remaining <= 0);
  showModal('deliverModal');
}

$('deliverForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = submitBtn(e, 'deliverForm');
  const invoiceId = $('deliverInvoiceId').value;
  const amount = Number($('deliverPayAmount').value) || 0;
  const mode = $('deliverPayMode').value;

  confirmRun({
    title: 'Confirmer la livraison',
    message: amount > 0
      ? `Livrer la commande ${invoiceId} et encaisser ${money(amount)} ?\nLe stock sera déduit.`
      : `Livrer la commande ${invoiceId} ?\nLe stock sera déduit.`
  }, () => runAction(
    server('confirmOrder', invoiceId, { amount, mode }),
    r => {
      hideModal('deliverModal');
      setTimeout(() => showInvoice(r.invoiceId), 250);
    },
    btn
  ));
});

function cancelInvoiceUI(id) {
  $('cancelInvoiceId').value = id;
  $('cancelInvoiceLabel').textContent = id;
  $('cancelReason').value = '';
  showModal('cancelModal');
}

/**
 * Rechargement des données : UN seul appel serveur (produits, stock, mouvements, factures…).
 * Si un rechargement est déjà en cours, la demande suivante attend qu'il se termine puis en lance
 * un nouveau (les données lues avant votre enregistrement ne doivent pas écraser l'affichage).
 */
let refreshRunning = null;
let refreshNext = null;

function refresh() {
  if (!refreshRunning) {
    refreshRunning = flushQueue().then(() => doRefresh()).finally(() => { refreshRunning = null; });
    return refreshRunning;
  }

  if (!refreshNext) {
    refreshNext = refreshRunning.then(() => {
      refreshNext = null;
      return refresh();
    });
  }

  return refreshNext;
}

function doRefresh() {
  return server('getAppData').then(data => {
    const cart = APP.cart;
    const token = APP.token;
    const editInvoice = APP.editInvoice;

    data.products = data.stockReport; // la liste des produits est déduite du rapport de stock

    APP = { ...APP, ...data, token, cart, editInvoice };

    $('loading').classList.add('d-none');
    $('appShell').classList.remove('d-none');
    $('loginScreen').classList.add('d-none');
    $('changePasswordScreen').classList.add('d-none');
    $('logoutBtn').classList.remove('d-none');
    $('app').classList.remove('d-none');

    renderAll();

    // Le tableau de bord est la page d'accueil : rechargé s'il est affiché et plus à jour
    if (isDashActive() && !dashBusy && (!APP.dash || APP.dash.dataVersion !== APP.dataVersion)) loadDashboard();

    prefetchDetails();   // en arrière-plan : détails des dernières factures pour l'impression hors ligne
  }).catch(e => {
    if (handleSessionError(e)) return;
    if (/bloqué par l.administrateur/i.test(e.message)) return; // déjà affiché sur la page de connexion
    toast(e.message, true);
  });
}

/* ===== Présence : signal régulier tant que l'application est ouverte (point vert de la gestion des utilisateurs) ===== */
const HEARTBEAT_MS = 60 * 1000;

setInterval(() => {
  if (APP.token && APP.user) server('touchSession').catch(handleSessionError);
}, HEARTBEAT_MS);

/* ===== Mise à jour en temps réel (sans recharger la page) ===== */
const SYNC_INTERVAL_MS = 10000; // délai entre deux vérifications
let syncBusy = false;
let syncTick = 0;
let lastInteract = Date.now();

['pointerdown', 'keydown', 'touchstart', 'wheel'].forEach(ev =>
  document.addEventListener(ev, () => { lastInteract = Date.now(); }, { passive: true })
);

/**
 * Demande le numéro de version des données ; recharge l'affichage seulement s'il a changé.
 * Sans aucune action depuis 2 minutes, la vérification passe de 10 s à 30 s (moins d'appels inutiles).
 */
function syncCheck(force) {
  if (syncBusy || document.hidden || !APP.token || !APP.user) return Promise.resolve();

  if (force !== true && Date.now() - lastInteract > 120000 && (syncTick++ % 3) !== 0) return Promise.resolve();

  // Ne pas fermer une liste déroulante que l'utilisateur est en train d'utiliser
  if (document.activeElement && document.activeElement.tagName === 'SELECT') return Promise.resolve();

  syncBusy = true;

  return server('getDataVersion')
    .then(v => {
      if (v === APP.dataVersion) return null;

      return refresh();
    })
    .catch(e => {
      handleSessionError(e);
      // autres erreurs (réseau…) : silencieux, nouvel essai au prochain passage
    })
    .finally(() => { syncBusy = false; });
}

setInterval(syncCheck, SYNC_INTERVAL_MS);
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncCheck(true); });

/** Affiche l'erreur de connexion ; un compte bloqué s'affiche en avertissement avec une icône. */
function showLoginError(message) {
  const box = $('loginError');
  const blocked = /bloqué par l.administrateur/i.test(message);

  const missing = /n.existe pas/i.test(message);

  box.classList.toggle('alert-danger', !blocked);
  box.classList.toggle('alert-warning', blocked);
  box.innerHTML = (blocked ? '<i class="bi bi-lock-fill me-1"></i><strong>Compte bloqué.</strong> '
    : missing ? '<i class="bi bi-person-x-fill me-1"></i>' : '') + esc(message);
  box.classList.remove('d-none');
}

function showLogin(message) {
  resetChat();
  $('appShell').classList.add('d-none');
  $('changePasswordScreen').classList.add('d-none');
  $('loginScreen').classList.remove('d-none');
  $('logoutBtn').classList.add('d-none');
  $('loginError').classList.add('d-none');
  if (message) showLoginError(message);
  $('loginUsername').focus();
  updateNetBanner();
  updateLoginNote();
}

function showChangePassword() {
  $('loginScreen').classList.add('d-none');
  $('appShell').classList.add('d-none');
  $('changePasswordScreen').classList.remove('d-none');
  $('passwordError').classList.add('d-none');
}

/** Connexion sans Internet : le mot de passe est vérifié sur l'appareil (jamais conservé en clair). */
async function offlineLogin(username, password) {
  const { creds } = await OFFSTORE.verify(username, password);   // lance l'erreur à afficher si refusé
  const rec = await OFFSTORE.getRead(username, 'getAppData', []);

  if (!rec) throw new Error('Aucune donnée enregistrée sur cet appareil pour ce compte : connectez-vous une fois avec Internet.');

  APP.token = null;             // pas de session serveur : elle sera ouverte au retour d'Internet
  APP.user = creds.user;
  APP.offlineSession = true;
  APP.dash = null;
  cacheInfo.getAppData = rec.t;
  offqLoad();

  if (isDashActive()) loadDashboard();
  return refresh();
}

/** Zone d'information de la page de connexion selon l'état du réseau. */
function updateLoginNote() {
  const note = $('loginOfflineNote');
  if (!note) return;

  note.classList.toggle('d-none', !(isOffline() && !APP.user));
}

$('loginForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = $('loginBtn');
  const username = $('loginUsername').value.trim().toLowerCase();
  const password = $('loginPassword').value;
  setBusy(btn, true);

  const onlineLogin = () => server('login', username, password).then(r => {
    APP.token = r.token;
    APP.user = r.user;
    APP.offlineSession = false;
    APP.dash = null; // jamais de chiffres d'un autre compte
    offqLoad();      // opérations restées en attente hors ligne pour ce compte
    $('loginPassword').value = '';

    // Connexion hors ligne possible ensuite : empreinte du mot de passe + jeton d'appareil (pas de mot de passe en clair)
    if (!r.mustChangePassword && OFFSTORE.canLoginOffline) {
      OFFSTORE.saveCreds(r.user.username, password, r.user, { stamp: r.stamp, deviceToken: r.deviceToken }).catch(() => {});
    }

    if (r.mustChangePassword) { showChangePassword(); return; }

    if (isDashActive()) loadDashboard(); // en parallèle du chargement des données
    return refresh();
  });

  const run = isOffline()
    ? offlineLogin(username, password)
    : onlineLogin().catch(err => {
        // Internet coupé pendant la connexion : on bascule sur la vérification locale
        if (looksNetwork(err) || err.offline) return offlineLogin(username, password);
        throw err;
      });

  run
    .then(() => { $('loginPassword').value = ''; })
    .catch(err => showLoginError(err.message))
    .finally(() => setBusy(btn, false));
});

$('changePasswordForm').addEventListener('submit', e => {
  e.preventDefault();

  const n = $('newPassword').value;

  if (n !== $('confirmPassword').value) {
    $('passwordError').textContent = 'Les deux nouveaux mots de passe ne correspondent pas.';
    $('passwordError').classList.remove('d-none');
    return;
  }

  const btn = submitBtn(e, 'changePasswordForm');
  setBusy(btn, true);

  server('changePassword', $('currentPassword').value, n)
    .then(r => {
      toast(r.message);

      if (OFFSTORE.canLoginOffline && APP.user) {
        OFFSTORE.saveCreds(APP.user.username, n, APP.user, { stamp: r.stamp, deviceToken: r.deviceToken }).catch(() => {});
      }

      $('changePasswordForm').reset();
      return refresh();
    })
    .catch(err => {
      $('passwordError').textContent = err.message;
      $('passwordError').classList.remove('d-none');
    })
    .finally(() => setBusy(btn, false));
});

/** Ferme tout ce qui est ouvert, réinitialise l'application et affiche la page de connexion. */
function endSessionUI(message) {
  closeConfirm(false);

  document.querySelectorAll('.modal.show').forEach(m => {
    const inst = bootstrap.Modal.getInstance(m);
    if (inst) inst.hide();
  });

  APP = {
    token: null,
    user: null,
    sizes: [],
    products: [],
    services: [],
    movements: [],
    invoices: [],
    users: [],
    categories: {},
    cart: [],
    fullPaid: false
  };
  setFullPaid(false);
  showLogin(message);
}

$('logoutBtn').addEventListener('click', () => {
  confirmRun({
    title: 'Déconnexion',
    message: OFFQ.length
      ? `Il reste ${OFFQ.length} opération(s) hors ligne non synchronisée(s) : elles seront envoyées à votre prochaine connexion avec ce navigateur. Voulez-vous vraiment vous déconnecter ?`
      : 'Voulez-vous vraiment vous déconnecter ?',
    yes: 'Oui, me déconnecter',
    no: 'Non'
  }, () => {
    (APP.token ? server('logout') : Promise.resolve()).catch(() => {}).finally(() => endSessionUI());
  });
});

$('stockSearch').addEventListener('input', debounce(() => { resetPage('stock'); renderStock(APP.stockReport || []); }));
$('invoiceSearch').addEventListener('input', debounce(() => {
  resetPage('invoice'); resetPage('proforma');
  renderInvoices(); renderProformas();
}));
$('movementSearch').addEventListener('input', debounce(() => { resetPage('movement'); renderMovements(); }));
$('productSearch').addEventListener('input', debounce(() => { resetPage('product'); renderProducts(APP.stockReport || APP.products); }));

// Recherche dans les listes de produits (entrée, sortie, facture)
['entryProduct', 'exitProduct', 'invoiceProduct'].forEach(id => {
  const box = $(id + 'Search');
  box.addEventListener('input', debounce(() => fillProductSelect(id), 120));
  box.addEventListener('keydown', e => { if (e.key === 'Enter') e.preventDefault(); });
});

$('productCategory').addEventListener('change', () => updateCategoryFields());

$('invoiceAdvance').addEventListener('input', () => {
  if (APP.fullPaid) {
    APP.fullPaid = false;
    $('payAllCheck').checked = false;
  }
  updateInvoiceTotals();
});
$('payAllCheck').addEventListener('change', e => {
  if (e.target.checked && !APP.cart.length) {
    e.target.checked = false;
    toast('Ajoutez d’abord au moins un article.', true);
    return;
  }
  setFullPaid(e.target.checked);
});

$('productForm').addEventListener('submit', e => {
  e.preventDefault();

  const productBtn = submitBtn(e, 'productForm');
  const editingProduct = !!$('productId').value;

  const goProduct = () => runAction(server('saveProduct', {
    id: $('productId').value,
    category: $('productCategory').value,
    model: $('productModel').value,
    color: $('productColor').value,
    size: productSizeValue(),
    price: $('productPrice').value,
    initialStock: $('productInitial').value
  }), () => { resetProductForm(); hideModal('productModal'); }, productBtn);

  confirmRun({
    title: editingProduct ? 'Modifier le produit' : 'Ajouter le produit',
    message: editingProduct
      ? `Enregistrer les modifications de « ${$('productModel').value.trim()} » ?`
      : `Ajouter « ${$('productModel').value.trim()} » au catalogue ?`
  }, goProduct);
});

$('cancelEdit').addEventListener('click', resetProductForm);

$('entryForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = submitBtn(e, 'entryForm');

  confirmRun({
    title: 'Confirmer l’entrée de stock',
    message: `Enregistrer une entrée de ${$('entryQty').value} unité(s) en stock ?`
  }, () => runAction(server('addMovement', {
    type: 'ENTREE',
    productId: $('entryProduct').value,
    quantity: $('entryQty').value,
    reason: $('entryReason').value
  }), () => { $('entryForm').reset(); hideModal('entryModal'); }, btn));
});

$('exitForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = submitBtn(e, 'exitForm');

  confirmRun({
    title: 'Confirmer la sortie de stock',
    message: `Enregistrer une sortie de ${$('exitQty').value} unité(s) du stock ?`
  }, () => runAction(server('addMovement', {
    type: 'SORTIE',
    productId: $('exitProduct').value,
    quantity: $('exitQty').value,
    reason: $('exitReason').value
  }), () => { $('exitForm').reset(); hideModal('exitModal'); }, btn));
});

$('addInvoiceItem').addEventListener('click', () => {
  const p = APP.products.find(p => p.id === $('invoiceProduct').value);
  const quantity = Number($('invoiceQty').value);

  if (!p) {
    toast('Sélectionnez un produit.', true);
    return;
  }

  if (!Number.isInteger(quantity) || quantity < 1) {
    toast('Quantité invalide.', true);
    return;
  }

  // Couleur à choisir (ex. cachet Rouge / Bleu)
  const colors = lineColorsOf(p);
  const checked = document.querySelector('input[name="invoiceColor"]:checked');
  const color = colors && checked ? checked.value : '';

  if (colors && !colors.includes(color)) {
    toast('Choisissez la couleur.', true);
    return;
  }

  // Stock disponible (en tenant compte de ce qui est déjà dans la facture)
  const available = availableOf(p.id);
  const already = inCartQty(p.id);

  if (already + quantity > available) {
    // Facture déjà validée : le stock ne peut pas être dépassé.
    if (APP.editInvoice && APP.editInvoice.status !== 'COMMANDE' && APP.editInvoice.status !== 'PROFORMA') {
      toast(
        `Stock insuffisant : ${available} disponible(s)` +
        (already ? `, dont ${already} déjà dans cette facture.` : '.'),
        true
      );
      return;
    }

    // Sinon : autorisé, la facture sera enregistrée comme commande provisoire.
    toast(`Stock insuffisant (${available} disponible(s)) : la facture sera enregistrée comme commande provisoire.`);
  }

  const existing = APP.cart.find(i => i.productId === p.id && (i.color || '') === color);

  if (existing) {
    existing.quantity += quantity;
  } else {
    APP.cart.push({
      productId: p.id,
      color,
      label: productLabel(p, color),
      price: p.price,
      quantity
    });
  }

  renderCart();

  // Prêt pour l'article suivant : on vide la recherche
  $('invoiceProductSearch').value = '';
  fillProductSelect('invoiceProduct', '');
  $('invoiceProductSearch').focus();
});

$('invoiceForm').addEventListener('submit', e => {
  e.preventDefault();

  if (!APP.cart.length) {
    toast('Ajoutez au moins un article.', true);
    return;
  }

  const total = APP.cart.reduce(
    (sum, i) => sum + Number(i.price) * Number(i.quantity), 0
  );

  const advance = Number($('invoiceAdvance').value) || 0;

  if (advance < 0 || advance > total) {
    toast('L’avance doit être comprise entre 0 et le total.', true);
    return;
  }

  const advanceChanged = APP.editInvoice
    ? advance !== (Number(APP.editInvoice.advance) || 0)
    : advance > 0;

  if (advanceChanged && !$('invoicePayMode').value) {
    toast('Choisissez le mode de paiement.', true);
    return;
  }

  // Proforma ouverte dans le formulaire : le bouton principal enregistre les modifications
  // (la validation en facture se fait depuis la liste des proformas)
  if (APP.editInvoice && APP.editInvoice.status === 'PROFORMA') {
    saveProformaFromForm(submitBtn(e, 'invoiceForm'));
    return;
  }

  const editId = APP.editInvoice ? APP.editInvoice.id : null;

  // Nouvelle facture : au moins 30 % du total versé en avance, sinon elle n'est pas validée
  if (!editId && !APP.invoiceClient && advance < minAdvanceFor(total)) {
    toast(`Avance insuffisante : une nouvelle facture exige au moins ${INVOICE_MIN_ADVANCE_PCT} % du total, soit ${money(minAdvanceFor(total))}. La facture n’est pas validée.`, true);
    $('invoiceAdvance').focus();
    return;
  }

  const send = editId
    ? (payload => server('updateInvoice', editId, payload))
    : (payload => server('createInvoice', payload));

  const btn = submitBtn(e, 'invoiceForm');

  const go = () => runAction(send({
    client: $('client').value,
    phone: $('phone').value,
    clientId: APP.invoiceClient ? APP.invoiceClient.id : '',
    refBc: $('refBcOn').checked ? $('refBc').value.trim() : '',
    notes: $('invoiceNotes').value,
    advance,
    payMode: $('invoicePayMode').value,
    allowOrder: isProvisional(),
    items: cartToItems(APP.cart)
  }), r => {
    APP.cart = [];
    hideModal('invoiceModal');
    resetInvoiceForm();
    if (r.invoiceId) setTimeout(() => showInvoice(r.invoiceId), 250);
  }, btn);

  if (editId) {
    confirmRun({
      title: 'Modifier la facture',
      message: `Enregistrer les modifications de la facture ${editId} ?`
    }, go);
  } else {
    confirmRun({
      title: 'Enregistrer la facture',
      message: `Créer la facture de « ${$('client').value.trim()} » pour un total de ${money(total)} ?`
    }, go);
  }
});

$('userForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = submitBtn(e, 'userForm');
  const username = $('userUsername').value;
  const active = $('userActiveInput').checked;
  const hasPassword = !!$('userPasswordInput').value;

  const go = () => runAction(server('saveUser', {
    username,
    name: $('userNameInput').value,
    password: $('userPasswordInput').value,
    role: $('userRoleInput').value,
    active
  }), () => { resetUserForm(); hideModal('userModal'); }, btn);

  const notes = [];
  if (!active) notes.push(`Le compte « ${username} » sera bloqué : il ne pourra plus se connecter.`);
  if (hasPassword) notes.push('Le mot de passe sera remplacé ; un changement sera demandé à la prochaine connexion.');

  if (notes.length) {
    confirmRun({ title: 'Confirmer la modification du compte', message: notes.join('\n'), danger: !active }, go);
  } else {
    const exists = (APP.users || []).some(u => String(u[0]).toLowerCase() === String(username).trim().toLowerCase());

    confirmRun({
      title: exists ? 'Modifier le compte' : 'Créer le compte',
      message: exists
        ? `Enregistrer les modifications du compte « ${username} » ?`
        : `Créer le compte « ${username} » ?`
    }, go);
  }
});

/* ===== Tableau de bord ===== */
const chartJsReady = new Promise(resolve => {
  const s = document.createElement('script');
  s.src = 'https://cdn.jsdelivr.net/npm/chart.js@4.4.1/dist/chart.umd.js';
  s.async = true;
  s.onload = () => resolve(!!window.Chart);
  s.onerror = () => resolve(false);
  document.head.appendChild(s);
});

const SB_COLORS = ['#4e73df', '#1cc88a', '#36b9cc', '#f6c23e', '#e74a3b', '#858796'];
const SB_HOVER = ['#2e59d9', '#17a673', '#2c9faf', '#dda20a', '#be2617', '#60616f'];
const isDashActive = () => $('dashPane').classList.contains('active');

let dashLine = null;
let dashDonut = null;

const dayLabel = k => { const [y, m, d] = k.split('-'); return `${d}/${m}/${y}`; };
const dayShort = k => { const [, m, d] = k.split('-'); return `${d}/${m}`; };
const addDaysKey = (k, n) => {
  const [y, m, d] = k.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + n)).toISOString().slice(0, 10);
};

let dashSeq = 0;      // seule la réponse de la dernière demande est affichée
let dashBusy = 0;
let dashCatchUp = false;

function loadDashboard(from, to) {
  if (!APP.user) return;

  const seq = ++dashSeq;
  dashBusy++;
  $('dashLoading').classList.remove('d-none');

  const simple = APP.user.role !== 'ADMIN'; // pas de recherche entre deux dates pour un simple utilisateur

  server('getDailyAdvanceReport',
    simple ? '' : (from !== undefined ? from : $('dashFrom').value),
    simple ? '' : (to !== undefined ? to : $('dashTo').value))
    .then(r => {
      if (seq !== dashSeq) return;
      renderDashboard(r);

      // Une écriture a eu lieu pendant le calcul : on relit une seule fois
      if (APP.dataVersion && r.dataVersion !== APP.dataVersion && !dashCatchUp && isDashActive()) {
        dashCatchUp = true;
        loadDashboard();
      } else {
        dashCatchUp = false;
      }
    })
    .catch(e => { if (seq === dashSeq && !handleSessionError(e)) toast(e.message, true); })
    .finally(() => {
      dashBusy--;
      if (seq === dashSeq) $('dashLoading').classList.add('d-none');
    });
}

function applyPreset(p) {
  const today = APP.dashToday;
  if (!today) { loadDashboard('', ''); return; }

  const from = p === 'today' ? today
    : p === 'month' ? today.slice(0, 8) + '01'
    : addDaysKey(today, -(Number(p) - 1));

  loadDashboard(from, today);
}

function modesText(map) {
  return Object.keys(map || {}).map(m => `${esc(m)} ${esc(money(map[m]))}`).join(' · ');
}

/** Garde en couleur le bouton de période qui correspond à la recherche affichée. */
function markActivePreset(r) {
  const t = r.today;
  const presets = {
    today: t,
    '7': addDaysKey(t, -6),
    '30': addDaysKey(t, -29),
    month: t.slice(0, 8) + '01'
  };
  let found = false;

  document.querySelectorAll('[data-preset]').forEach(b => {
    const on = !found && r.to === t && r.from === presets[b.dataset.preset];
    if (on) found = true;
    b.classList.toggle('active', on);
    b.setAttribute('aria-pressed', on ? 'true' : 'false');
  });
}

function renderDashboard(r) {
  APP.dashToday = r.today;
  $('dashFrom').value = r.from;
  $('dashTo').value = r.to;
  markActivePreset(r);

  // Tous les jours de la période (les jours sans encaissement comptent pour 0)
  const byDate = {};
  r.days.forEach(d => { byDate[d.date] = d; });

  const all = [];
  for (let k = r.from, n = 0; k <= r.to && n < 400; k = addDaysKey(k, 1), n++) {
    all.push(byDate[k] || { date: k, count: 0, total: 0, received: 0, remaining: 0, modes: {}, invoices: [], payments: [] });
  }

  const best = r.days.reduce((b, d) => (!b || d.received > b.received ? d : b), null);

  $('dashToday').textContent = money(r.todayReceived);
  $('dashTodayModes').innerHTML = modesText(r.todayByMode) +
    (r.todayExpense ? `<div class="text-danger">Dépenses déduites : −${esc(money(r.todayExpense))}</div>` : '');
  $('dashExpToday').textContent = money(r.todayExpense || 0);
  $('dashExpSum').textContent = money((r.totals && r.totals.expense) || 0);
  $('dashSum').textContent = money(r.totals.received);
  $('dashSumSub').textContent = `${r.totals.count} facture(s) émise(s) · ${all.length} jour(s)`;
  $('dashAvg').textContent = money(all.length ? Math.round(r.totals.received / all.length) : 0);
  $('dashBest').textContent = best && best.received > 0 ? money(best.received) : '—';
  $('dashBestSub').textContent = best && best.received > 0 ? dayLabel(best.date) : '';
  $('dashOutstanding').textContent = money(r.outstanding || 0);

  // Répartition par mode de paiement (anneau) + légende
  const modeNames = Object.keys(r.byMode || {}).sort((a, b) => r.byMode[b] - r.byMode[a]);
  const sumModes = modeNames.reduce((s, m) => s + r.byMode[m], 0);
  const pctOf = m => (sumModes ? Math.round(r.byMode[m] / sumModes * 100) : 0);

  $('dashModes').innerHTML = modeNames.length
    ? modeNames.map((m, i) => `
        <span class="me-3 text-nowrap d-inline-block mb-1">
          <i class="bi bi-circle-fill" style="color:${SB_COLORS[i % SB_COLORS.length]}"></i>
          ${esc(m)} <span class="text-muted">${esc(money(r.byMode[m]))} · ${pctOf(m)} %</span>
        </span>`).join('')
    : '';

  drawDashCharts(all, modeNames, r.byMode || {}, sumModes, pctOf);

  APP.dash = r;
  resetPage('dash');
  renderDashTable();
  resetPage('expense');
  renderExpenseTable();

  $('dashNote').textContent = r.cancelled
    ? `${r.cancelled} facture(s) annulée(s) exclue(s) du calcul.`
    : '';
}

const sbTooltip = {
  backgroundColor: 'rgb(255,255,255)',
  bodyColor: '#858796',
  titleColor: '#6e707e',
  borderColor: '#dddfeb',
  borderWidth: 1,
  padding: 15,
  displayColors: false,
  caretPadding: 10
};

const axisMoney = v => {
  const a = Math.abs(v);
  return a >= 1e6 ? (v / 1e6).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' M'
    : a >= 1e3 ? (v / 1e3).toLocaleString('fr-FR', { maximumFractionDigits: 1 }) + ' k'
    : String(v);
};

function drawDashCharts(all, modeNames, byMode, sumModes, pctOf) {
  const hasDays = all.some(d => d.received !== 0);

  $('dashLineEmpty').classList.toggle('d-none', hasDays);
  $('dashLineChart').classList.toggle('d-none', !hasDays);
  $('dashDonutEmpty').classList.toggle('d-none', sumModes > 0);
  $('dashDonut').classList.toggle('d-none', !(sumModes > 0));

  // Sans simple utilisateur, la colonne du graphique prend toute la largeur
  $('dashEarnCol').classList.toggle('col-xl-8', APP.user.role === 'ADMIN');
  $('dashEarnCol').classList.toggle('col-xl-12', APP.user.role !== 'ADMIN');

  chartJsReady.then(ok => {
    if (!ok) {
      $('dashLineEmpty').textContent = 'Graphique indisponible (connexion à Internet requise).';
      $('dashLineEmpty').classList.remove('d-none');
      return;
    }

    // Courbe « Earnings Overview »
    if (hasDays) {
      const labels = all.map(d => dayShort(d.date));
      const values = all.map(d => d.received);

      if (dashLine) {
        dashLine.data.labels = labels;
        dashLine.data.datasets[0].data = values;
        dashLine.$days = all;
        dashLine.update('none');
      } else {
        dashLine = new Chart($('dashLineChart'), {
          type: 'line',
          data: {
            labels,
            datasets: [{
              label: 'Encaissé',
              data: values,
              fill: true,
              tension: 0.3,
              backgroundColor: 'rgba(78, 115, 223, 0.05)',
              borderColor: 'rgba(78, 115, 223, 1)',
              pointRadius: 3,
              pointBackgroundColor: 'rgba(78, 115, 223, 1)',
              pointBorderColor: 'rgba(78, 115, 223, 1)',
              pointHoverRadius: 3,
              pointHoverBackgroundColor: 'rgba(78, 115, 223, 1)',
              pointHoverBorderColor: 'rgba(78, 115, 223, 1)',
              pointHitRadius: 10,
              pointBorderWidth: 2
            }]
          },
          options: {
            maintainAspectRatio: false,
            animation: { duration: 300 },
            layout: { padding: { left: 10, right: 25, top: 25, bottom: 0 } },
            interaction: { mode: 'index', intersect: false },
            scales: {
              x: { grid: { display: false }, ticks: { maxTicksLimit: 7, color: '#858796' } },
              y: {
                beginAtZero: true,
                ticks: { maxTicksLimit: 5, padding: 10, color: '#858796', callback: axisMoney },
                grid: { color: 'rgb(234, 236, 244)', borderDash: [2] },
                border: { display: false, dash: [2] }
              }
            },
            plugins: {
              legend: { display: false },
              tooltip: {
                ...sbTooltip,
                titleMarginBottom: 10,
                titleFont: { size: 14 },
                callbacks: {
                  title: items => dayLabel(dashLine.$days[items[0].dataIndex].date),
                  label: c => 'Encaissé : ' + money(c.parsed.y)
                }
              }
            }
          }
        });
      }

      dashLine.$days = all;
    }

    // Anneau « Revenue Sources »
    if (sumModes > 0) {
      const data = modeNames.map(m => byMode[m]);
      const bg = modeNames.map((m, i) => SB_COLORS[i % SB_COLORS.length]);
      const hv = modeNames.map((m, i) => SB_HOVER[i % SB_HOVER.length]);

      if (dashDonut) {
        dashDonut.data.labels = modeNames;
        Object.assign(dashDonut.data.datasets[0], { data, backgroundColor: bg, hoverBackgroundColor: hv });
        dashDonut.$pct = pctOf;
        dashDonut.update('none');
      } else {
        dashDonut = new Chart($('dashDonut'), {
          type: 'doughnut',
          data: {
            labels: modeNames,
            datasets: [{
              data,
              backgroundColor: bg,
              hoverBackgroundColor: hv,
              hoverBorderColor: 'rgba(234, 236, 244, 1)'
            }]
          },
          options: {
            maintainAspectRatio: false,
            cutout: '80%',
            plugins: {
              legend: { display: false },
              tooltip: {
                ...sbTooltip,
                callbacks: {
                  label: c => `${c.label} : ${money(c.parsed)} (${dashDonut.$pct(c.label)} %)`
                }
              }
            }
          }
        });
      }

      dashDonut.$pct = pctOf;
    }
  });
}

function toggleDayDetail(key) {
  const row = document.getElementById('dayDetail-' + key);
  if (row) row.classList.toggle('d-none');
}

document.querySelector('[data-bs-target="#dashPane"]')
  .addEventListener('shown.bs.tab', () => {
    if (!APP.dash || APP.dash.dataVersion !== APP.dataVersion) loadDashboard();
  });
$('dashApply').addEventListener('click', () => loadDashboard());
document.querySelectorAll('[data-preset]').forEach(b =>
  b.addEventListener('click', () => applyPreset(b.dataset.preset))
);

/* ===== Fenêtres modales ===== */
function showModal(id) { bootstrap.Modal.getOrCreateInstance($(id)).show(); }

function hideModal(id) {
  const m = bootstrap.Modal.getInstance($(id));
  if (m) m.hide();
}

function setInvoiceModalMode(editId, proforma) {
  $('invoiceModalTitle').textContent = proforma
    ? 'Modifier la proforma'
    : editId ? `Modifier la facture ${editId}` : 'Nouvelle facture';
  $('invoicePayModeHint').textContent = proforma
    ? 'Proforma : aucun encaissement.'
    : editId
      ? "En modification, ce mode s'applique uniquement à la différence d'avance (complément ou correction). Pour encaisser le reste, utilisez « Encaisser » dans la liste."
      : '';

  // Bouton « Proforma » : nouvelle facture ou modification d'une proforma (pas pour une facture existante)
  const pb = $('proformaBtn');
  pb.classList.toggle('d-none', !!editId);   // en modification, le bouton principal « Modifier la proforma » suffit

  // Proforma : aucun paiement à saisir (l'avance se saisit à la validation, depuis la liste)
  $('invoiceAdvanceBox').classList.toggle('d-none', !!proforma);
  $('refBcGroup').classList.toggle('d-none', !!proforma);   // la Ref BC concerne les factures
  document.querySelectorAll('#invoiceModal .pay-row').forEach(el => el.classList.toggle('d-none', !!proforma));
  if (pb.dataset.busy !== '1') {
    pb.innerHTML = '<i class="bi bi-file-earmark-text me-1"></i>' + (proforma ? 'Enregistrer la proforma' : 'Proforma');
  }
  refreshInvoiceSubmitLabel();
}

/** Texte du bouton d'enregistrement : facture normale ou commande provisoire. */
function refreshInvoiceSubmitLabel() {
  const btn = $('invoiceSubmitBtn');
  if (!btn || btn.dataset.busy === '1') return;

  btn.textContent = APP.editInvoice && APP.editInvoice.status === 'PROFORMA'
    ? 'Modifier la proforma'
    : APP.editInvoice
    ? 'Enregistrer les modifications'
    : isProvisional()
      ? 'Enregistrer la commande provisoire (sans sortie de stock)'
      : 'Créer la facture et déduire le stock';

  updateProformaDirty();
}

/** Signature du contenu de la proforma ouverte : sert à détecter si l'utilisateur a changé quelque chose. */
function proformaSignature() {
  return JSON.stringify({
    c: $('client').value.trim(),
    p: $('phone').value.trim(),
    n: $('invoiceNotes').value.trim(),
    i: cartToItems(APP.cart)
  });
}

/** Le bouton « Modifier la proforma » n'est actif que si le contenu a changé. */
function updateProformaDirty() {
  const btn = $('invoiceSubmitBtn');
  if (!btn || btn.dataset.busy === '1') return;

  btn.disabled = !!(APP.editInvoice && APP.editInvoice.status === 'PROFORMA') &&
    (!APP.proformaSnapshot || proformaSignature() === APP.proformaSnapshot);
}

/** Vrai si la facture sera enregistrée comme commande provisoire (aucune sortie de stock). */
function isProvisional() {
  if (APP.editInvoice) return APP.editInvoice.status === 'COMMANDE';
  return cartShortages().length > 0;
}

/** Produits dont la quantité totale dans le panier dépasse le stock disponible. */
function cartShortages() {
  return shortagesOf(APP.cart);
}

function shortagesOf(cart) {
  const need = {};

  (cart || []).forEach(i => {
    if (i.kind === 'PRINT') return;
    need[i.productId] = (need[i.productId] || 0) + Number(i.quantity);
  });

  return Object.keys(need)
    .filter(id => need[id] > availableOf(id))
    .map(id => ({ id, need: need[id], available: availableOf(id) }));
}

/** Bandeau d'information sous le panier (commande provisoire). */
function updateOrderNotice() {
  const box = $('invoiceOrderNotice');
  if (!box) return;

  let html = '';

  if (APP.editInvoice) {
    if (APP.editInvoice.status === 'COMMANDE') {
      html = '<strong>Commande provisoire</strong> : le stock sera déduit à la livraison (bouton « Livrer » dans la liste des factures).';
    } else if (APP.editInvoice.status === 'PROFORMA') {
      html = '<strong>Proforma</strong> : ni stock ni encaissement tant qu\'elle n\'est pas validée. En la validant, la facture ordinaire est créée' +
        (cartShortages().length
          ? ' en <strong>commande provisoire</strong> (stock insuffisant).'
          : ' et le stock est déduit.');
    }
  } else {
    const short = cartShortages();

    if (short.length) {
      html = '<strong>Stock insuffisant</strong> : ' +
        short.map(x => {
          const p = (APP.products || []).find(y => y.id === x.id);
          return `${esc(p ? productLabel(p) : x.id)} (demandé ${x.need}, disponible ${x.available})`;
        }).join(' ; ') +
        '.<br>La facture sera enregistrée comme <strong>commande provisoire</strong> : l\'avance est enregistrée, ' +
        'mais le stock ne sera déduit qu\'à la livraison.';
    }
  }

  box.innerHTML = html;
  box.classList.toggle('d-none', !html);
  refreshInvoiceSubmitLabel();
}

/** Remet le formulaire de facture à zéro (mode « nouvelle facture »). */
function resetInvoiceForm() {
  APP.editInvoice = null;
  APP.proformaSnapshot = null;
  APP.cart = [];
  $('invoiceForm').reset();
  syncRefBc();
  setInvoiceClientMode(null);
  $('invoiceAdvance').value = 0;
  setInvoiceModalMode(null);
  APP.printOptOpen = false;
  APP.printOtherOpen = false;
  setItemType('STOCK');
  setFullPaid(false);
  renderCart();
}

/** Champ « Ref BC » : actif seulement si le bouton est activé (le texte n'apparaît alors sur la facture). */
function syncRefBc() {
  const on = $('refBcOn').checked;

  $('refBc').disabled = !on;
  $('refBcField').classList.toggle('is-off', !on);
}

function setRefBc(text) {
  text = String(text || '');
  $('refBcOn').checked = !!text;
  $('refBc').value = text;
  syncRefBc();
}

$('refBcOn').addEventListener('change', () => {
  syncRefBc();
  if ($('refBcOn').checked) $('refBc').focus();
});

/** Verrouille (ou libère) le nom et le téléphone quand la facture est faite pour un client abonné. */
function setInvoiceClientMode(c) {
  APP.invoiceClient = c || null;
  $('client').readOnly = !!c;
  $('phone').readOnly = !!c;
  $('invoiceClientNote').classList.toggle('d-none', !c);
}

function openInvoiceModal() {
  if (APP.editInvoice || APP.invoiceClient) resetInvoiceForm();
  fillProductSelect('invoiceProduct');
  fillServiceSelect();
  showModal('invoiceModal');
}

/** Ouvre la facture existante dans le formulaire pour la modifier (administrateur). */
/** Reconstruit le panier du formulaire à partir des lignes d'une facture ou d'une proforma. */
function cartFromLines(lines) {
  const qty = {};

  const cart = lines.map(l => {
    if (l.type === 'IMPRESSION') {
      const s = serviceOf(l.productId);

      // Format personnalisé « 30 × 40 cm » : on retrouve la longueur et la largeur
      const cm = s && s.mode === 'FORMAT' ? /^([\d.,]+) × ([\d.,]+) cm$/.exec(l.size || '') : null;

      return {
        kind: 'PRINT',
        serviceId: l.productId,
        width: l.width,
        height: l.height,
        format: printFormatOf(s, l),
        customLabel: printCustomOf(s, l),
        customLength: cm ? cm[1].replace(',', '.') : '',
        customWidth: cm ? cm[2].replace(',', '.') : '',
        paper: l.color || '',
        sizeText: l.size,
        label: [l.model, l.color, l.size].filter(Boolean).join(' — '),
        price: l.price,
        quantity: l.quantity
      };
    }

    qty[l.productId] = (qty[l.productId] || 0) + l.quantity;

    return {
      productId: l.productId,
      color: l.color,
      label: [l.model, l.color, l.size].filter(Boolean).join(' - '),
      price: l.price,
      quantity: l.quantity
    };
  });

  return { cart, qty };
}

/** Articles du panier au format attendu par le serveur (facture ou proforma). */
function cartToItems(cart) {
  return cart.map(i => i.kind === 'PRINT'
    ? {
        kind: 'PRINT',
        serviceId: i.serviceId,
        width: i.width,
        height: i.height,
        format: i.format || '',
        customLabel: i.customLabel || '',
        customLength: i.customLength || '',
        customWidth: i.customWidth || '',
        paper: i.paper || '',
        quantity: i.quantity,
        price: Number(i.price)
      }
    : {
        kind: 'STOCK',
        productId: i.productId,
        color: i.color || '',
        quantity: i.quantity,
        price: Number(i.price)
      });
}

function editInvoice(id, btn, proforma) {
  setBusy(btn, true);

  server(proforma ? 'getProformaDetails' : 'getInvoiceDetails', id).then(d => {
    resetInvoiceForm();

    const built = cartFromLines(d.lines);
    const qty = built.qty;
    APP.cart = built.cart;

    // Une commande provisoire n'a rien déduit du stock : aucune quantité d'origine à ajouter au disponible
    APP.editInvoice = {
      id,
      qty: ['COMMANDE', 'PROFORMA'].includes(d.invoice.status) ? {} : qty,
      status: d.invoice.status,
      advance: Number(d.invoice.advance) || 0
    };

    $('client').value = d.invoice.client || '';
    $('phone').value = d.invoice.phone || '';
    $('invoiceNotes').value = d.invoice.notes || '';
    setRefBc(d.invoice.refBc);
    $('invoiceAdvance').value = d.invoice.advance || 0;

    setInvoiceModalMode(id, !!proforma);
    fillProductSelect('invoiceProduct');
    fillServiceSelect();
    renderCart();

    if (proforma) {                       // contenu d'origine : « Modifier la proforma » reste inactif tant que rien ne change
      APP.proformaSnapshot = proformaSignature();
      updateProformaDirty();
    }

    showModal('invoiceModal');
  }).catch(e => toast(e.message, true))
    .finally(() => setBusy(btn, false));
}


/* ===== Factures proforma ===== */
/** Enregistre (ou modifie) la proforma à partir du formulaire, puis l'imprime. */
function saveProformaFromForm(btn) {
  const client = $('client').value.trim();

  if (!client) {
    toast('Le nom du client est obligatoire.', true);
    $('client').focus();
    return;
  }
  if (!APP.cart.length) {
    toast('Ajoutez au moins un article.', true);
    return;
  }

  const proId = APP.editInvoice && APP.editInvoice.status === 'PROFORMA' ? APP.editInvoice.id : null;

  runAction(server('saveProforma', proId, {
    client,
    phone: $('phone').value,
    notes: $('invoiceNotes').value,
    items: cartToItems(APP.cart)
  }), r => {
    APP.cart = [];
    hideModal('invoiceModal');
    resetInvoiceForm();
    $('viewProformas').checked = true;
    setInvoiceView(true);
    if (!r.unchanged && r.proformaId) setTimeout(() => showInvoice(r.proformaId, true), 250);
  }, btn);
}

$('proformaBtn').addEventListener('click', () => saveProformaFromForm($('proformaBtn')));
['client', 'phone', 'invoiceNotes'].forEach(id => $(id).addEventListener('input', updateProformaDirty));

function editProforma(id, btn) { editInvoice(id, btn, true); }

/**
 * Boîte de confirmation de validation d'une proforma : avance versée (champ) et case « Tout payé ».
 * Renvoie { advance, payMode } si l'utilisateur valide, sinon null.
 */
function askProformaValidation(client, total, short, advance, payMode) {
  return askConfirm({
    title: 'Valider la proforma',
    message: `Transformer la proforma de « ${client} » (${money(total)}) en facture ordinaire ?\n` +
      (short
        ? 'Stock insuffisant : ce sera enregistré comme commande provisoire (bon de commande, stock déduit à la livraison).'
        : 'Le stock sera déduit.') +
      '\nCette action est définitive.',
    yes: 'Oui, valider',
    no: 'Non',
    advanceTotal: Number(total) || 0,
    advanceMin: minAdvanceFor(Number(total) || 0),
    advanceValue: advance,
    payModeValue: payMode
  }).then(ok => ok ? confirmAdvanceResult() : null);
}

/** Valide une proforma depuis la liste (avance 0) : elle devient une facture ordinaire. */
function validateProformaUI(id, btn) {
  const p = (APP.proformas || []).find(x => x.id === id);
  if (!p) return;

  setBusy(btn, true);

  server('getProformaDetails', id).then(d => {
    const cart = cartFromLines(d.lines).cart;
    const short = shortagesOf(cart).length > 0;

    return askProformaValidation(d.invoice.client, d.invoice.total, short, 0, '').then(pay => {
      if (!pay) return;

      return runAction(server('validateProforma', id, {
        client: d.invoice.client,
        phone: d.invoice.phone,
        notes: d.invoice.notes,
        advance: pay.advance,
        payMode: pay.payMode,
        allowOrder: short,
        items: cartToItems(cart)
      }), r => setTimeout(() => showInvoice(r.invoiceId), 250));
    });
  }).catch(e => { if (!handleSessionError(e)) toast(e.message, true); })
    .finally(() => setBusy(btn, false));
}

function renderProformas() {
  const list = APP.proformas || [];
  const q = $('invoiceSearch').value.trim().toLowerCase();

  $('proformaCount').textContent = list.length;

  const rows = list.filter(p =>
    [dateText(p.date), p.client, p.phone, p.total, p.userName, p.modifiedByName].join(' ').toLowerCase().includes(q)
  );

  $('proformaTable').innerHTML = pageSlice('proforma', rows).map(p => `
    <tr>
      <td>${dateText(p.date)}</td>
      <td>${esc(p.client)}</td>
      <td>${esc(p.phone || '—')}</td>
      <td>${money(p.total)}</td>
      <td>${esc(p.userName)}${p.modifiedBy
        ? `<div class="small text-muted">modifiée par ${esc(p.modifiedByName)} le ${dateText(p.modifiedAt)}</div>` : ''}</td>
      <td class="text-nowrap">
        <button class="btn btn-outline-primary action-btn" onclick="showInvoice('${esc(p.id)}', true)">Voir</button>
        <button class="btn btn-outline-secondary action-btn" onclick="editProforma('${esc(p.id)}', this)">Modifier</button>
        <button class="btn btn-outline-success action-btn" onclick="validateProformaUI('${esc(p.id)}', this)">Valider</button>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="6" class="text-center text-muted py-3">Aucune proforma</td></tr>';

  renderPager('proforma', rows.length);
}

/** Bascule la liste affichée dans le menu Facturation : factures ou proformas. */
function setInvoiceView(proforma) {
  $('invoiceListBox').classList.toggle('d-none', proforma);
  $('proformaListBox').classList.toggle('d-none', !proforma);
  $('invoiceListTitle').textContent = proforma ? 'Factures proforma' : 'Historique des factures';
  $('invoiceSearch').placeholder = proforma
    ? 'Rechercher par client, téléphone, date ou montant…'
    : 'Rechercher par numéro, client, date, montant ou statut…';
}

$('viewInvoices').addEventListener('change', () => setInvoiceView(false));
$('viewProformas').addEventListener('change', () => setInvoiceView(true));

// Fermeture sans enregistrer : on abandonne la modification en cours
$('invoiceModal').addEventListener('hidden.bs.modal', () => {
  if (APP.editInvoice) resetInvoiceForm();
});
function openEntryModal() { fillProductSelect('entryProduct'); showModal('entryModal'); }
function openExitModal() { fillProductSelect('exitProduct'); showModal('exitModal'); }
function openProductModal() { resetProductForm(); showModal('productModal'); }
function openUserModal() { resetUserForm(); showModal('userModal'); }

function resetUserForm() {
  $('userForm').reset();
  $('userUsername').readOnly = false;
  $('userFormTitle').textContent = 'Ajouter un utilisateur';
}

function editUser(username) {
  const r = APP.users.find(u => String(u[0]) === String(username));
  if (!r) return;

  $('userForm').reset();
  $('userUsername').value = r[0];
  $('userUsername').readOnly = true; // l'identifiant identifie le compte à modifier
  $('userNameInput').value = r[1];
  $('userRoleInput').value = String(r[2]).toUpperCase() === 'ADMIN' ? 'ADMIN' : 'USER';
  $('userActiveInput').checked = r[3] === true;
  $('userFormTitle').textContent = 'Modifier l’utilisateur';
  showModal('userModal');
}

$('cancelForm').addEventListener('submit', e => {
  e.preventDefault();

  const btn = submitBtn(e, 'cancelForm');
  const invoiceId = $('cancelInvoiceId').value;

  confirmRun({
    title: 'Annuler la facture',
    message: `Annuler définitivement la facture ${invoiceId} ?\nLe stock sera réintégré.`,
    danger: true
  }, () => runAction(
    server('cancelInvoice', invoiceId, $('cancelReason').value),
    () => hideModal('cancelModal'),
    btn
  ));
});

/* ===== Pagination (tous les tableaux) ===== */
const PAGE_SIZES = [10, 25, 50, 100];
const PAGER = {};

const pagerState = key => PAGER[key] || (PAGER[key] = { page: 1, size: PAGE_SIZES[0] });
const resetPage = key => { pagerState(key).page = 1; };

function pageSlice(key, rows) {
  const st = pagerState(key);
  const pages = Math.max(1, Math.ceil(rows.length / st.size));
  if (st.page > pages) st.page = pages;

  const start = (st.page - 1) * st.size;
  return rows.slice(start, start + st.size);
}

function renderPager(key, total) {
  const el = $(key + 'Pager');
  if (!el) return;

  if (!total) { el.innerHTML = ''; return; }

  const st = pagerState(key);
  const pages = Math.max(1, Math.ceil(total / st.size));
  const from = (st.page - 1) * st.size + 1;
  const to = Math.min(total, st.page * st.size);

  // Première page, dernière page et pages voisines de la page courante
  const nums = [];
  for (let p = 1; p <= pages; p++) {
    if (p === 1 || p === pages || Math.abs(p - st.page) <= 1) nums.push(p);
    else if (nums[nums.length - 1] !== '…') nums.push('…');
  }

  const item = (label, page, disabled, active) => `
    <li class="page-item ${disabled ? 'disabled' : ''} ${active ? 'active' : ''}">
      <button type="button" class="page-link" ${disabled ? 'disabled' : ''}
        onclick="gotoPage('${key}', ${page})">${label}</button>
    </li>`;

  el.innerHTML = `
    <div class="d-flex align-items-center gap-3 flex-wrap">
      <span class="pager-info">${from}–${to} sur ${total}</span>
      <select class="form-select form-select-sm pager-size" aria-label="Lignes par page"
        onchange="setPageSize('${key}', this.value)">
        ${PAGE_SIZES.map(n =>
          `<option value="${n}" ${n === st.size ? 'selected' : ''}>${n} / page</option>`
        ).join('')}
      </select>
    </div>
    <nav aria-label="Pagination">
      <ul class="pagination pagination-sm mb-0">
        ${item('‹', st.page - 1, st.page <= 1, false)}
        ${nums.map(p => p === '…'
          ? '<li class="page-item disabled"><span class="page-link">…</span></li>'
          : item(p, p, false, p === st.page)).join('')}
        ${item('›', st.page + 1, st.page >= pages, false)}
      </ul>
    </nav>`;
}

const PAGER_RENDER = {
  stock: () => renderStock(APP.stockReport || []),
  product: () => renderProducts(APP.stockReport || APP.products),
  movement: () => renderMovements(),
  invoice: () => renderInvoices(),
  client: () => renderClients(),
  proforma: () => renderProformas(),
  user: () => renderUsers(),
  service: () => renderServices(),
  dash: () => renderDashTable(),
  expense: () => renderExpenseTable()
};

function gotoPage(key, page) {
  pagerState(key).page = Math.max(1, Number(page) || 1);
  PAGER_RENDER[key]();
}

function setPageSize(key, size) {
  const st = pagerState(key);
  st.size = Number(size) || PAGE_SIZES[0];
  st.page = 1;
  PAGER_RENDER[key]();
}

const PAY_TYPE_LABEL = { AVANCE: 'Avance', PAIEMENT: 'Paiement', CORRECTION: 'Correction' };

function renderDashTable() {
  const r = APP.dash;
  if (!r) return;

  const days = r.days.slice().reverse(); // jour le plus récent en premier

  $('dashTable').innerHTML = pageSlice('dash', days).map(d => `
    <tr>
      <td class="fw-semibold">${esc(dayLabel(d.date))}</td>
      <td class="text-end">${d.count}</td>
      <td class="text-end">${money(d.total)}</td>
      <td class="text-end">
        <strong>${money(d.received)}</strong>
        ${Object.keys(d.modes).length ? `<div class="small text-muted">${modesText(d.modes)}</div>` : ''}
        ${d.expense ? `<div class="small text-danger">Encaissé brut ${money(d.gross)} · Dépenses −${money(d.expense)}</div>` : ''}
      </td>
      <td class="text-end">${money(d.remaining)}</td>
      <td class="text-end">
        <button class="btn btn-outline-primary action-btn" onclick="toggleDayDetail('${esc(d.date)}')">Détail</button>
      </td>
    </tr>
    <tr class="day-detail d-none" id="dayDetail-${esc(d.date)}">
      <td colspan="6">
        <div class="fw-semibold small mb-1">Paiements encaissés</div>
        <div class="table-responsive mb-2">
          <table class="table table-sm mb-0">
            <thead><tr><th>Heure</th><th>N° facture</th><th>Client</th><th>Type</th>${APP.user.role === 'ADMIN' ? '<th>Mode</th>' : ''}<th class="text-end">Montant</th><th>Utilisateur</th></tr></thead>
            <tbody>
              ${d.payments.map(p => `
                <tr>
                  <td>${esc(p.time)}</td><td>${esc(p.invoiceId)}</td><td>${esc(p.client)}</td>
                  <td>${esc(PAY_TYPE_LABEL[p.type] || p.type)}</td>${APP.user.role === 'ADMIN' ? `<td>${esc(p.mode)}</td>` : ''}
                  <td class="text-end">${money(p.amount)}</td><td>${esc(p.user)}</td>
                </tr>`).join('') || '<tr><td colspan="7" class="text-muted">Aucun paiement ce jour-là.</td></tr>'}
            </tbody>
          </table>
        </div>
        <div class="fw-semibold small mb-1">Dépenses du jour</div>
        <div class="table-responsive mb-2">
          <table class="table table-sm mb-0">
            <thead><tr><th>Heure</th><th>Motif</th><th class="text-end">Montant</th><th>Responsable</th></tr></thead>
            <tbody>
              ${d.expenses.map(x => `
                <tr>
                  <td>${esc(x.time)}</td><td>${esc(x.reason)}</td>
                  <td class="text-end text-danger">−${money(x.amount)}</td><td>${esc(x.userName)}</td>
                </tr>`).join('') || '<tr><td colspan="4" class="text-muted">Aucune dépense ce jour-là.</td></tr>'}
            </tbody>
          </table>
        </div>
        <div class="fw-semibold small mb-1">Factures émises ce jour</div>
        <div class="table-responsive">
          <table class="table table-sm mb-0">
            <thead><tr><th>N° facture</th><th>Heure</th><th>Client</th><th class="text-end">Total</th><th class="text-end">Versé à ce jour</th><th class="text-end">Reste</th><th>Utilisateur</th></tr></thead>
            <tbody>
              ${d.invoices.map(i => `
                <tr>
                  <td>${esc(i.id)}${i.status === 'COMMANDE' ? ' <span class="badge text-bg-warning ms-1">Commande</span>' : ''}</td><td>${esc(i.time)}</td><td>${esc(i.client)}</td>
                  <td class="text-end">${money(i.total)}</td>
                  <td class="text-end">${money(i.advance)}</td>
                  <td class="text-end">${money(i.remaining)}</td>
                  <td>${esc(i.user)}</td>
                </tr>`).join('') || '<tr><td colspan="7" class="text-muted">Aucune facture émise ce jour-là.</td></tr>'}
            </tbody>
          </table>
        </div>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="6" class="text-center text-muted py-3">Aucune activité sur cette période</td></tr>';

  $('dashFoot').innerHTML = r.days.length ? `
    <tr class="table-light">
      <th>Total</th>
      <th class="text-end">${r.totals.count}</th>
      <th class="text-end">${money(r.totals.total)}</th>
      <th class="text-end">${money(r.totals.received)}</th>
      <th class="text-end">${money(r.totals.remaining)}</th>
      <th></th>
    </tr>` : '';

  renderPager('dash', days.length);
}

/** Historique des dépenses de la période affichée (plus récentes en premier). */
function renderExpenseTable() {
  const r = APP.dash;
  if (!r) return;

  const list = [];
  r.days.slice().reverse().forEach(d =>
    d.expenses.slice().reverse().forEach(x => list.push({ date: d.date, ...x }))
  );

  $('expenseTable').innerHTML = pageSlice('expense', list).map(x => `
    <tr>
      <td>${esc(dayLabel(x.date))}</td>
      <td>${esc(x.time)}</td>
      <td>${esc(x.reason)}</td>
      <td class="text-end text-danger"><strong>−${money(x.amount)}</strong></td>
      <td>${esc(x.userName)}${x.userName !== x.user ? ` <span class="text-muted small">(${esc(x.user)})</span>` : ''}</td>
    </tr>
  `).join('') ||
    '<tr><td colspan="5" class="text-center text-muted py-3">Aucune dépense sur cette période</td></tr>';

  $('expenseFoot').innerHTML = list.length ? `
    <tr class="table-light">
      <th colspan="3">Total des dépenses</th>
      <th class="text-end text-danger">−${money((r.totals && r.totals.expense) || 0)}</th>
      <th></th>
    </tr>` : '';

  renderPager('expense', list.length);
}

/* ===== Facture : stock actuel et couleur de l'article sélectionné ===== */
function stockOf(id) {
  const p = (APP.stockReport || []).find(x => x.id === id);
  return p ? Number(p.stock) || 0 : 0;
}

function lineColorsOf(p) {
  const rules = p ? (APP.categories || {})[p.category] : null;
  return rules && Array.isArray(rules.lineColors) ? rules.lineColors : null;
}

/** Stock utilisable : en modification, on ajoute les quantités de la facture d'origine. */
function availableOf(id) {
  return stockOf(id) + ((APP.editInvoice && APP.editInvoice.qty[id]) || 0);
}

function inCartQty(id) {
  return (APP.cart || [])
    .filter(i => i.productId === id)
    .reduce((sum, i) => sum + i.quantity, 0);
}

function updateInvoiceArticle() {
  const hint = $('invoiceStockHint');
  const group = $('invoiceColorGroup');
  const box = $('invoiceColorOptions');
  const p = (APP.products || []).find(x => x.id === $('invoiceProduct').value);

  if (!p) {
    hint.innerHTML = '';
    box.innerHTML = '';
    group.classList.add('d-none');
    return;
  }

  // Stock actuel, avant ajout de la quantité commandée
  const stock = availableOf(p.id);
  const already = inCartQty(p.id);

  hint.innerHTML =
    (stock <= 0
      ? '<strong class="text-danger">Rupture de stock</strong>'
      : `Stock actuel : <strong class="${stock <= 5 ? 'text-danger' : 'text-success'}">${stock}</strong>`) +
    (already ? ` <span class="text-muted">· déjà ${already} dans cette facture</span>` : '');

  // Couleur à choisir (boutons radio), la première par défaut
  const colors = lineColorsOf(p);
  group.classList.toggle('d-none', !colors);

  if (!colors) {
    box.innerHTML = '';
    return;
  }

  const checked = document.querySelector('input[name="invoiceColor"]:checked');
  const keep = checked && colors.includes(checked.value) ? checked.value : colors[0];

  box.innerHTML = colors.map((c, n) => `
    <div class="form-check form-check-inline">
      <input class="form-check-input" type="radio" name="invoiceColor"
        id="invoiceColor${n}" value="${esc(c)}" ${c === keep ? 'checked' : ''}>
      <label class="form-check-label" for="invoiceColor${n}">${esc(c)}</label>
    </div>`).join('');
}

$('invoiceProduct').addEventListener('change', updateInvoiceArticle);

/* ===== Travaux d'impression : catalogue (menu Produits) ===== */
const fmtArea = a => a.toFixed(2).replace('.', ',');
const MAX_PRINT_LENGTH_MM = 100000;

function serviceOf(id) {
  return (APP.services || []).find(s => s.id === id);
}

const MODE_LABEL = { SURFACE: 'Au m²', FORMAT: 'Par format', METRE: 'Au mètre', UNITE: 'À la pièce', LIBRE: 'Prix libre' };

function servicePriceText(s) {
  if (s.mode === 'FORMAT') {
    return s.formats.map(f => `${esc(f.name)} : ${money(f.price)}`).join(' · ') +
      ((s.papers || []).length ? `<div class="small text-muted">Papiers : ${(s.papers || []).map(esc).join(', ')}</div>` : '');
  }
  if (s.mode === 'METRE') {
    return `${money(s.pricePerM2)} / m` +
      (s.formats.length ? ' · ' + s.formats.map(f => `${esc(f.name)} : ${money(f.price)}`).join(' · ') : '');
  }
  if (s.mode === 'UNITE') return `${money(s.pricePerM2)} / pièce`;
  if (s.mode === 'LIBRE') return 'Prix saisi à la facturation';
  return `${money(s.pricePerM2)} / m²`;
}

function renderServices() {
  if (!APP.user || APP.user.role !== 'ADMIN') return;

  const rows = APP.services || [];

  $('serviceTable').innerHTML = pageSlice('service', rows).map(s => `
    <tr>
      <td><strong>${esc(s.name)}</strong></td>
      <td>${MODE_LABEL[s.mode] || s.mode}</td>
      <td>${s.mode === 'SURFACE' ? esc(s.maxWidth) + ' mm' : '<span class="text-muted">—</span>'}</td>
      <td>${servicePriceText(s)}</td>
      <td>${s.active ? 'Oui' : 'Non'}</td>
      <td class="text-nowrap">
        <button class="btn btn-outline-primary action-btn"
          onclick="editService('${esc(s.id)}')">Modifier</button>
        <button class="btn btn-outline-secondary action-btn"
          onclick="toggleService('${esc(s.id)}',${!s.active},this)">
          ${s.active ? 'Désactiver' : 'Activer'}
        </button>
      </td>
    </tr>
  `).join('') ||
    '<tr><td colspan="6" class="text-center text-muted py-3">Aucun travail d\'impression</td></tr>';

  renderPager('service', rows.length);
}

function updateServiceFormMode() {
  const mode = $('serviceMode').value;
  $('serviceSurfaceGroup').classList.toggle('d-none', mode === 'FORMAT' || mode === 'LIBRE');
  $('serviceFormatGroup').classList.toggle('d-none', mode !== 'FORMAT' && mode !== 'METRE');
  $('servicePaperGroup').classList.toggle('d-none', mode !== 'FORMAT');
  $('serviceFormatsLabel').textContent = mode === 'METRE'
    ? 'Autres options et prix (Ar) — facultatif'
    : 'Formats et prix (Ar) *';
  $('serviceMaxWidthGroup').classList.toggle('d-none', mode !== 'SURFACE');
  $('servicePriceLabel').textContent =
    (mode === 'METRE' ? 'Prix au mètre (Ar)' : mode === 'UNITE' ? 'Prix par pièce (Ar)' : 'Prix au m² (Ar)') + ' *';
}

function resetServiceForm() {
  $('serviceForm').reset();
  $('serviceId').value = '';
  $('serviceMaxWidth').value = 1500;
  $('serviceFormTitle').textContent = 'Ajouter un travail d\'impression';
  updateServiceFormMode();
}

function openServiceModal() { resetServiceForm(); showModal('serviceModal'); }

function editService(id) {
  const s = serviceOf(id);
  if (!s) return;

  $('serviceId').value = s.id;
  $('serviceName').value = s.name;
  $('serviceMode').value = s.mode;
  $('serviceMaxWidth').value = s.maxWidth || 1500;
  $('servicePriceM2').value = s.pricePerM2;
  $('serviceFormats').value = s.formats.map(f => `${f.name}:${f.price}`).join('; ');
  $('servicePapers').value = (s.papers || []).join('; ');
  $('serviceActive').checked = s.active;
  $('serviceFormTitle').textContent = 'Modifier le travail d\'impression';
  updateServiceFormMode();
  showModal('serviceModal');
}

function toggleService(id, active, btn) {
  const s = serviceOf(id);

  confirmRun({
    title: active ? 'Activer le travail d’impression' : 'Désactiver le travail d’impression',
    message: `${active ? 'Activer' : 'Désactiver'} « ${s ? s.name : id} » ?`,
    danger: !active
  }, () => runAction(server('setServiceActive', id, active), null, btn));
}

$('serviceMode').addEventListener('change', updateServiceFormMode);

$('serviceForm').addEventListener('submit', e => {
  e.preventDefault();

  const serviceBtn = submitBtn(e, 'serviceForm');
  const editingService = !!$('serviceId').value;

  const goService = () => runAction(server('saveService', {
    id: $('serviceId').value,
    name: $('serviceName').value,
    mode: $('serviceMode').value,
    maxWidth: $('serviceMaxWidth').value,
    pricePerM2: $('servicePriceM2').value,
    formats: $('serviceFormats').value,
    papers: $('servicePapers').value,
    active: $('serviceActive').checked
  }), () => { resetServiceForm(); hideModal('serviceModal'); }, serviceBtn);

  confirmRun({
    title: editingService ? 'Modifier le travail d’impression' : 'Ajouter le travail d’impression',
    message: editingService
      ? `Enregistrer les modifications de « ${$('serviceName').value.trim()} » ?`
      : `Ajouter « ${$('serviceName').value.trim()} » à la liste ?`
  }, goService);
});

/* ===== Facture : travaux d'impression ===== */
function setItemType(type) {
  const print = type === 'PRINT';
  $('itemTypeStock').checked = !print;
  $('itemTypePrint').checked = print;
  $('stockItemBlock').classList.toggle('d-none', print);
  $('printItemBlock').classList.toggle('d-none', !print);
  if (print) updatePrintForm();
}

function fillServiceSelect() {
  const el = $('printService');
  const current = el.value;
  const list = (APP.services || []).filter(s => s.active);

  el.innerHTML = list.length
    ? list.map(s => `<option value="${esc(s.id)}">${esc(s.name)}</option>`).join('')
    : '<option value="">Aucun travail disponible</option>';

  el.value = list.some(s => s.id === current) ? current : (list[0] ? list[0].id : '');
  updatePrintForm();
}

/** Service au mètre avec options (Impression DTF) et bouton « Autre option » activé ? */
function printOptionMode(s) {
  return !!s && s.mode === 'METRE' && s.formats.length > 0 && !!APP.printOptOpen;
}

/** Valeurs « format » / « dimension libre » d'une ligne d'impression existante (modification de facture). */
function printFormatOf(s, l) {
  if (!s) return '';
  if (s.mode === 'FORMAT') {
    return s.formats.some(f => f.name === l.size) ? l.size : (/ cm$/.test(l.size || '') ? 'AUTRE' : l.size);
  }
  if (s.mode === 'METRE' && !(l.height > 0)) {
    return s.formats.some(f => f.name === l.size) ? l.size : 'AUTRE';
  }
  return '';
}

function printCustomOf(s, l) {
  return printFormatOf(s, l) === 'AUTRE' ? l.size : '';
}

function updatePrintForm() {
  const s = serviceOf($('printService').value);
  const surface = !!s && s.mode === 'SURFACE';
  const format = !!s && s.mode === 'FORMAT';
  const metre = !!s && s.mode === 'METRE';
  const libre = !!s && s.mode === 'LIBRE';
  const hasOptions = metre && s.formats.length > 0;

  if (!hasOptions) APP.printOptOpen = false;
  if (!format) APP.printOtherOpen = false;
  const optionMode = printOptionMode(s);

  $('printSurfaceGroup').classList.toggle('d-none', !surface);
  $('printFreeGroup').classList.toggle('d-none', !libre);
  $('printFormatGroup').classList.toggle('d-none', !format);
  $('printLengthGroup').classList.toggle('d-none', !metre || optionMode);
  $('printOptionGroup').classList.toggle('d-none', !hasOptions);
  $('printOptionPanel').classList.toggle('d-none', !optionMode);
  $('printOptionToggleText').textContent = optionMode ? 'Retour au prix au mètre' : 'Autre option';

  $('printMaxHint').textContent = !s || format || optionMode || libre ? ''
    : surface ? `Largeur maximale : ${s.maxWidth} mm · ${money(s.pricePerM2)} / m²`
    : `Prix par défaut : ${money(s.pricePerM2)} ${metre ? '/ mètre' : '/ pièce'} (modifiable dans la facture)`;

  if (surface) $('printWidth').max = s.maxWidth;

  if (format) {
    const sel = $('printFormat');
    const keep = sel.value;

    sel.innerHTML = s.formats
      .map(f => `<option value="${esc(f.name)}">${esc(f.name)} — ${money(f.price)}</option>`)
      .join('');

    if (s.formats.some(f => f.name === keep)) sel.value = keep;

    // Bouton « Autre » : format personnalisé (longueur × largeur en cm + prix)
    $('printOtherPanel').classList.toggle('d-none', !APP.printOtherOpen);
    $('printOtherToggleText').textContent = APP.printOtherOpen ? 'Retour aux formats' : 'Autre';
    sel.disabled = !!APP.printOtherOpen;

    // Papiers disponibles (définis dans Produits › Travaux d'impression)
    const papers = s.papers || [];
    const pSel = $('printPaper');
    const keepPaper = pSel.value;

    $('printPaperGroup').classList.toggle('d-none', !papers.length);
    pSel.innerHTML = '<option value="">Papier non précisé</option>' +
      papers.map(p => `<option value="${esc(p)}">${esc(p)}</option>`).join('');
    if (papers.includes(keepPaper)) pSel.value = keepPaper;
  }

  if (hasOptions) {
    const sel = $('printOption');
    const keep = sel.value;

    sel.innerHTML = s.formats
      .map(f => `<option value="${esc(f.name)}">${esc(f.name)} — ${money(f.price)}</option>`)
      .join('') + '<option value="AUTRE">Autre dimension (prix libre)</option>';

    if (Array.from(sel.options).some(o => o.value === keep)) sel.value = keep;
    $('printCustomGroup').classList.toggle('d-none', sel.value !== 'AUTRE');
  }

  updatePrintPreview();
}

/** Calcule le prix unitaire du travail saisi (même règle que le serveur). */
function printCalc() {
  const s = serviceOf($('printService').value);
  if (!s) return null;

  if (s.mode === 'FORMAT') {
    const paper = $('printPaper').value || '';

    if (APP.printOtherOpen) {
      const len = Number($('printOtherLength').value);
      const wid = Number($('printOtherWidth').value);
      const price = Math.round(Number($('printOtherPrice').value));

      if (!(len > 0) || !(wid > 0) || !(price > 0)) return { s, incomplete: true, other: true };
      if (len > 1000 || wid > 1000) return { s, error: 'Dimensions maximales : 1000 cm.' };

      const cm = n => String(Math.round(n * 100) / 100).replace('.', ',');

      return {
        s, unit: price, sizeText: `${cm(len)} × ${cm(wid)} cm`, format: 'AUTRE',
        customLength: len, customWidth: wid, paper, width: 0, height: 0
      };
    }

    const f = s.formats.find(x => x.name === $('printFormat').value);
    return f ? { s, unit: f.price, sizeText: f.name, format: f.name, paper, width: 0, height: 0 } : { s, incomplete: true };
  }

  if (s.mode === 'UNITE') {
    return { s, unit: s.pricePerM2, sizeText: '', width: 0, height: 0 };
  }

  // Prix libre (pose d'une affiche) : aucun tarif de référence, prix saisi obligatoire
  if (s.mode === 'LIBRE') {
    const price = Math.round(Number($('printFreePrice').value));

    return price > 0
      ? { s, unit: price, sizeText: '', width: 0, height: 0 }
      : { s, incomplete: true, free: true };
  }

  if (printOptionMode(s)) {
    const opt = $('printOption').value;

    if (opt !== 'AUTRE') {
      const f = s.formats.find(x => x.name === opt);
      return f ? { s, unit: f.price, sizeText: f.name, format: f.name, width: 0, height: 0 } : { s, incomplete: true };
    }

    // Dimension libre : dimension et prix obligatoires
    const label = $('printCustomLabel').value.trim();
    const price = Number($('printCustomPrice').value);

    if (!label || !(price > 0)) return { s, incomplete: true, custom: true };

    return { s, unit: price, sizeText: label, format: 'AUTRE', customLabel: label, width: 0, height: 0 };
  }

  if (s.mode === 'METRE') {
    const mm = Math.round(Number($('printLength').value) * 1000);

    if (!(mm > 0)) return { s, incomplete: true };
    if (mm > MAX_PRINT_LENGTH_MM) return { s, error: `Longueur maximale : ${MAX_PRINT_LENGTH_MM / 1000} m.` };

    return {
      s,
      unit: Math.round(mm / 1000 * s.pricePerM2),
      width: 0,
      height: mm,
      sizeText: `${fmtArea(mm / 1000)} m`
    };
  }

  const w = Number($('printWidth').value);
  const h = Number($('printHeight').value);

  if (!(w > 0) || !(h > 0)) return { s, incomplete: true };
  if (w > s.maxWidth) return { s, error: `Largeur maximale : ${s.maxWidth} mm.` };
  if (h > MAX_PRINT_LENGTH_MM) return { s, error: `Longueur maximale : ${MAX_PRINT_LENGTH_MM} mm.` };

  const area = w * h / 1e6;

  return {
    s,
    unit: Math.round(area * s.pricePerM2),
    area,
    width: w,
    height: h,
    sizeText: `${w} × ${h} mm (${fmtArea(area)} m²)`
  };
}

function updatePrintPreview() {
  const box = $('printPreview');
  const c = printCalc();
  const qty = Math.max(1, Number($('printQty').value) || 1);

  if (!c || c.incomplete) { box.innerHTML = ''; return; }
  if (c.error) { box.innerHTML = `<span class="text-danger">${esc(c.error)}</span>`; return; }

  box.innerHTML =
    (c.area ? `Surface : <strong>${fmtArea(c.area)} m²</strong> · ` : '') +
    `Prix unitaire : <strong>${money(c.unit)}</strong> · ` +
    `Total : <strong>${money(c.unit * qty)}</strong>`;
}

$('printService').addEventListener('change', () => { APP.printOptOpen = false; APP.printOtherOpen = false; updatePrintForm(); });

$('printOtherToggle').addEventListener('click', () => {
  APP.printOtherOpen = !APP.printOtherOpen;
  updatePrintForm();
  if (APP.printOtherOpen) $('printOtherLength').focus();
});

['printOtherLength', 'printOtherWidth', 'printOtherPrice'].forEach(id => $(id).addEventListener('input', updatePrintPreview));

$('printOptionToggle').addEventListener('click', () => {
  APP.printOptOpen = !APP.printOptOpen;
  updatePrintForm();
});

$('printOption').addEventListener('change', () => {
  $('printCustomGroup').classList.toggle('d-none', $('printOption').value !== 'AUTRE');
  updatePrintPreview();
});

['printCustomLabel', 'printCustomPrice'].forEach(id => $(id).addEventListener('input', updatePrintPreview));
['printWidth', 'printHeight', 'printLength', 'printQty', 'printFreePrice'].forEach(id => $(id).addEventListener('input', updatePrintPreview));
$('printFormat').addEventListener('change', updatePrintPreview);

document.querySelectorAll('input[name="itemType"]').forEach(r =>
  r.addEventListener('change', () => setItemType(r.value))
);

$('addPrintItem').addEventListener('click', () => {
  const c = printCalc();
  const quantity = Number($('printQty').value);

  if (!c) { toast('Aucun travail d\'impression disponible.', true); return; }
  if (c.error) { toast(c.error, true); return; }
  if (c.incomplete) {
    toast(c.other ? 'Indiquez la longueur, la largeur (cm) et le prix (obligatoire).' : c.free ? 'Indiquez le prix (obligatoire).' : c.custom ? 'Indiquez la dimension et le prix (obligatoire).' : c.s.mode === 'FORMAT' ? 'Choisissez un format.' : c.s.mode === 'METRE' ? 'Indiquez la longueur (m).' : 'Indiquez la largeur et la longueur (mm).', true);
    return;
  }
  if (!Number.isInteger(quantity) || quantity < 1) { toast('Quantité invalide.', true); return; }

  const existing = APP.cart.find(i =>
    i.kind === 'PRINT' && i.serviceId === c.s.id && i.sizeText === c.sizeText && Number(i.price) === c.unit && (i.paper || '') === (c.paper || '')
  );

  if (existing) {
    existing.quantity += quantity;
  } else {
    APP.cart.push({
      kind: 'PRINT',
      serviceId: c.s.id,
      width: c.width,
      height: c.height,
      format: c.format || '',
      customLabel: c.customLabel || '',
      customLength: c.customLength || '',
      customWidth: c.customWidth || '',
      paper: c.paper || '',
      sizeText: c.sizeText,
      label: [c.s.name, c.paper, c.sizeText].filter(Boolean).join(' — '),
      price: c.unit,
      quantity
    });
  }

  renderCart();

  $('printWidth').value = '';
  $('printHeight').value = '';
  $('printLength').value = '';
  $('printCustomLabel').value = '';
  $('printCustomPrice').value = '';
  $('printOtherLength').value = '';
  $('printOtherWidth').value = '';
  $('printOtherPrice').value = '';
  $('printFreePrice').value = '';
  $('printQty').value = 1;
  updatePrintPreview();
  ($('printSurfaceGroup').classList.contains('d-none') ? ($('printLengthGroup').classList.contains('d-none') ? $('printQty') : $('printLength')) : $('printWidth')).focus();
});

/* ===== Habillage : logo et titre de page ===== */
document.querySelectorAll('.js-logo').forEach(img => { img.src = LOGO_URI; });

document.querySelectorAll('#mainTabs [data-bs-toggle="pill"]').forEach(b =>
  b.addEventListener('shown.bs.tab', () => {
    $('pageTitle').textContent = (b.querySelector('span') || b).textContent.trim();
  })
);

document.querySelector('[data-bs-target="#userPane"]')
  .addEventListener('shown.bs.tab', () => loadPresence());

// Le point vert se met à jour tant que le menu Utilisateurs est affiché
setInterval(() => {
  if (!document.hidden && $('userPane').classList.contains('active')) loadPresence();
}, 15000);

/* ===================================================================
 * CHAT INTERNE : discussion générale + conversations privées, fichiers,
 * actualisation toutes les 3 s quand le menu Chat est ouvert
 * (toutes les 15 s en arrière-plan, pour la pastille de messages non lus).
 * ================================================================= */
const CHAT_POLL_MS = 3000;
const CHAT_BG_EVERY = 5;            // en arrière-plan : 1 interrogation sur 5 (15 s)
const CHAT_MAX_FILE = 15 * 1024 * 1024;
const CHAT_BLOCKED = ['exe', 'bat', 'cmd', 'com', 'msi', 'scr', 'vbs', 'ps1', 'jar', 'js', 'apk'];
const CHAT_IMAGES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp'];

let CHAT = null;

function resetChat() {
  if (CHAT && CHAT.files) Object.values(CHAT.files).forEach(f => URL.revokeObjectURL(f.url));

  CHAT = {
    conv: 'ALL', ver: '', lastSeq: 0, msgs: [], users: [], convs: {}, online: {},
    onlineKey: '', busy: false, again: false, sending: false, pending: [],
    pendingFile: null, files: {}, ticks: 0, sig: '', lastChange: 0
  };

  if ($('chatMessages')) {
    $('chatMessages').innerHTML = '';
    $('chatList').innerHTML = '';
    $('chatInput').value = '';
    $('chatFileChip').classList.add('d-none');
    $('chatShell').classList.remove('chat-open');
    $('chatBadge').classList.add('d-none');
  }
}

const chatActive = () => $('chatPane').classList.contains('active');

const chatInitials = name =>
  String(name || '?').trim().split(/\s+/).slice(0, 2).map(s => s[0]).join('').toUpperCase() || '?';

const chatTime = t => new Date(t).toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' });

const chatSize = n => n >= 1048576 ? (n / 1048576).toFixed(1) + ' Mo'
  : n >= 1024 ? Math.round(n / 1024) + ' Ko' : n + ' o';

const chatText = s => esc(s).replace(/(https?:\/\/[^\s<]+)/g,
  u => `<a href="${u}" target="_blank" rel="noopener noreferrer">${u}</a>`);

function chatDayLabel(t) {
  const d = new Date(t);
  const today = new Date();
  const yesterday = new Date(today.getTime() - 86400000);
  const same = (a, b) => a.toDateString() === b.toDateString();

  if (same(d, today)) return 'Aujourd’hui';
  if (same(d, yesterday)) return 'Hier';
  return d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
}

function chatFileIcon(type, name) {
  const ext = (String(name).split('.').pop() || '').toLowerCase();

  if (String(type).startsWith('image/')) return 'bi-file-earmark-image';
  if (type === 'application/pdf' || ext === 'pdf') return 'bi-file-earmark-pdf';
  if (['xls', 'xlsx', 'csv'].includes(ext)) return 'bi-file-earmark-spreadsheet';
  if (['doc', 'docx', 'txt', 'rtf'].includes(ext)) return 'bi-file-earmark-text';
  if (['zip', 'rar', '7z'].includes(ext)) return 'bi-file-earmark-zip';
  return 'bi-file-earmark';
}

/** Nom affiché d'une conversation. */
function chatConvName(conv) {
  if (conv === 'ALL') return 'Discussion générale';
  const u = CHAT.users.find(x => x.username === conv);
  return u ? u.name : conv;
}

function chatAvatarHtml(conv) {
  if (conv === 'ALL') return '<i class="bi bi-people-fill"></i>';

  const dot = CHAT.online[conv] ? '<span class="dot dot-on"></span>' : '';
  return esc(chatInitials(chatConvName(conv))) + dot;
}

function renderChatList() {
  const convs = CHAT.convs || {};
  const last = c => (convs[c] && convs[c].last) || null;

  const others = CHAT.users.slice().sort((a, b) => {
    const ta = last(a.username) ? last(a.username).t : 0;
    const tb = last(b.username) ? last(b.username).t : 0;
    return tb - ta || a.name.localeCompare(b.name, 'fr');
  });

  const row = (conv, title, group) => {
    const l = last(conv);
    const unread = convs[conv] ? convs[conv].unread : 0;
    const prev = l ? `${l.mine ? 'Vous : ' : (conv === 'ALL' ? esc(l.who) + ' : ' : '')}${esc(l.text)}` : '<span class="fst-italic">Aucun message</span>';

    return `
      <div class="chat-conv ${conv === CHAT.conv ? 'active' : ''}" data-conv="${esc(conv)}" role="button" tabindex="0">
        <div class="chat-avatar ${group ? 'group' : ''}">${chatAvatarHtml(conv)}</div>
        <div class="chat-conv-body">
          <div class="chat-conv-top">
            <span class="chat-conv-name">${esc(title)}</span>
            <span class="chat-conv-time">${l ? esc(chatTime(l.t)) : ''}</span>
          </div>
          <div class="chat-conv-last">
            <span class="chat-conv-prev">${prev}</span>
            ${unread ? `<span class="badge rounded-pill text-bg-primary">${unread}</span>` : ''}
          </div>
        </div>
      </div>`;
  };

  $('chatList').innerHTML = row('ALL', 'Discussion générale', true) +
    others.map(u => row(u.username, u.name, false)).join('');
}

function renderChatHeader() {
  $('chatTitle').textContent = chatConvName(CHAT.conv);
  $('chatHeadAvatar').className = 'chat-avatar' + (CHAT.conv === 'ALL' ? ' group' : '');
  $('chatHeadAvatar').innerHTML = chatAvatarHtml(CHAT.conv);
  $('chatSub').textContent = CHAT.conv === 'ALL'
    ? 'Tous les utilisateurs'
    : (CHAT.online[CHAT.conv] ? 'En ligne' : 'Hors ligne');
}

/** Coches comme WhatsApp : ✓ non lu, ✓✓ bleues lu (en groupe : lu par tous les autres comptes). */
function chatTicks(m) {
  const total = m.rt || 0;
  const read = m.rd || 0;
  const all = total > 0 && read >= total;
  const title = total <= 1
    ? (all ? 'Lu' : 'Non lu')
    : (read ? `Lu par ${read} sur ${total}` : 'Non lu');

  return ` <span class="ticks ${all ? 'read' : ''}" title="${title}" aria-label="${title}"><i class="bi ${read > 0 ? 'bi-check2-all' : 'bi-check2'}"></i></span>`;
}

function chatMsgHtml(m, sending) {
  const mine = m.from === APP.user.username;
  const group = CHAT.conv === 'ALL';

  let file = '';

  if (m.file) {
    const isImg = CHAT_IMAGES.includes(m.file.type);
    const cached = CHAT.files[m.seq];

    file = (isImg && cached ? `<img class="chat-img" src="${cached.url}" alt="${esc(m.file.name)}">` : '') + `
      <div class="chat-file">
        <i class="bi ${chatFileIcon(m.file.type, m.file.name)}"></i>
        <div class="flex-grow-1 min-w-0">
          <div class="fn">${esc(m.file.name)}</div>
          <div class="fs">${esc(chatSize(m.file.size))}</div>
        </div>
        ${sending ? '' : `
          ${isImg && !cached ? `<button type="button" class="btn btn-outline-secondary" data-chat-act="view" data-seq="${m.seq}">Voir</button>` : ''}
          <button type="button" class="btn btn-outline-primary" data-chat-act="download" data-seq="${m.seq}"><i class="bi bi-download"></i></button>`}
      </div>`;
  }

  const menuBtn = sending ? '' : `
      <button type="button" class="chat-msg-menu" data-chat-menu="${m.seq}" data-mine="${mine ? 1 : 0}"
        data-deleted="${m.deleted ? 1 : 0}" aria-label="Options du message"><i class="bi bi-chevron-down"></i></button>`;

  const prog = sending && m.file && m.pid ? `
      <div class="chat-prog"><div class="chat-prog-bar" data-prog="${m.pid}" style="width:${Number(m.pct) || 0}%"></div></div>
      <div class="chat-prog-row">
        <span data-progtxt="${m.pid}">${esc(m.label || 'Envoi du fichier…')}</span>
        ${m.cancelable ? `<button type="button" class="chat-prog-cancel" data-chat-cancel="${m.pid}">Annuler</button>` : ''}
      </div>` : '';

  if (m.deleted) {
    return `
      <div class="chat-msg deleted ${mine ? 'mine' : ''}">
        ${!mine && group ? `<div class="who">${esc(m.fromName)}</div>` : ''}
        ${menuBtn}
        <div class="txt"><i class="bi bi-slash-circle me-1"></i>${mine ? 'Vous avez supprimé ce message' : 'Ce message a été supprimé'}</div>
        <div class="meta">${esc(chatTime(m.t))}</div>
      </div>`;
  }

  return `
    <div class="chat-msg ${mine ? 'mine' : ''} ${sending ? 'sending' : ''} ${sending && m.file ? 'uploading' : ''}">
      ${!mine && group ? `<div class="who">${esc(m.fromName)}</div>` : ''}
      ${menuBtn}
      ${file}
      ${prog}
      ${m.text ? `<div class="txt">${chatText(m.text)}</div>` : ''}
      <div class="meta">${sending ? '<i class="bi bi-clock"></i> envoi…' : esc(chatTime(m.t)) + (mine ? chatTicks(m) : '')}</div>
    </div>`;
}

function renderChatMessages(stick) {
  closeChatMenu();

  const box = $('chatMessages');
  const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
  const keep = box.scrollTop;

  let html = '';
  let day = '';

  CHAT.msgs.forEach(m => {
    const label = chatDayLabel(m.t);

    if (label !== day) {
      day = label;
      html += `<div class="chat-day">${esc(label)}</div>`;
    }
    html += chatMsgHtml(m, false);
  });

  CHAT.pending.forEach(p => {
    html += chatMsgHtml({
      seq: 0, t: p.t, from: APP.user.username, fromName: APP.user.name, text: p.text,
      file: p.file ? { name: p.file.name, type: p.file.type, size: p.file.size } : null,
      pid: p.id, pct: p.pct, label: p.label, cancelable: p.cancelable
    }, true);
  });

  box.innerHTML = html || '<div class="chat-empty"><i class="bi bi-chat-dots fs-1 d-block mb-2"></i>Aucun message pour le moment.<br>Écrivez le premier !</div>';

  if (stick || nearBottom) box.scrollTop = box.scrollHeight;
  else box.scrollTop = keep;
}

function updateChatBadge() {
  const total = Object.values(CHAT.convs || {}).reduce((sum, e) => sum + (e.unread || 0), 0);
  const badge = $('chatBadge');

  badge.textContent = total > 99 ? '99+' : total;
  badge.classList.toggle('d-none', !total);
}

function chatApply(r, force) {
  const onlineKey = JSON.stringify(r.online || {});
  const onlineChanged = onlineKey !== CHAT.onlineKey;

  CHAT.online = r.online || {};
  CHAT.onlineKey = onlineKey;

  if (!r.changed) {
    if (onlineChanged) { renderChatList(); renderChatHeader(); }
    return;
  }

  CHAT.ver = r.ver;
  CHAT.users = r.users || CHAT.users;
  CHAT.convs = r.convs || {};

  // Le serveur renvoie les derniers messages avec leur état à jour (supprimé, lu / non lu)
  CHAT.msgs = r.messages;
  CHAT.lastSeq = CHAT.msgs.length ? CHAT.msgs[CHAT.msgs.length - 1].seq : 0;
  CHAT.lastChange = Date.now();

  // Signature des messages affichés : si rien n'a changé dans CETTE conversation (message d'une autre
  // conversation, simple pastille…), on évite de reconstruire toute la liste (pas de scintillement)
  const sig = r.messages.map(m =>
    m.seq + ':' + (m.deleted ? 1 : 0) + ':' + m.rd + ':' + m.rt + ':' + (m.text ? m.text.length : 0)
  ).join(',');
  const same = !force && sig === CHAT.sig;
  CHAT.sig = sig;

  renderChatList();
  renderChatHeader();
  if (!same) renderChatMessages(force);
  updateChatBadge();
}

function chatPoll(force) {
  if (!APP.token || !APP.user || document.hidden) return Promise.resolve();

  if (CHAT.busy) {
    if (force) CHAT.again = true;
    return Promise.resolve();
  }

  CHAT.busy = true;

  const conv = CHAT.conv;
  const token = APP.token;
  const state = CHAT;

  return server('chatSync', conv, force ? 0 : CHAT.lastSeq, force ? '' : CHAT.ver, chatActive())
    .then(r => {
      // réponse devenue inutile (changement de conversation ou déconnexion pendant l'appel)
      if (state !== CHAT || APP.token !== token || conv !== CHAT.conv) return;
      chatApply(r, force);
    })
    .catch(e => { handleSessionError(e); /* autres erreurs : silencieux, nouvel essai dans 3 s */ })
    .finally(() => {
      state.busy = false;

      if (state === CHAT && state.again) {
        state.again = false;
        chatPoll(true);
      }
    });
}

function openChatConv(conv) {
  if (conv === CHAT.conv && CHAT.msgs.length) {
    $('chatShell').classList.add('chat-open');
    chatPoll(true);
    return;
  }

  CHAT.conv = conv;
  CHAT.msgs = [];
  CHAT.lastSeq = 0;
  CHAT.sig = '';
  CHAT.pending = [];
  $('chatShell').classList.add('chat-open');
  renderChatList();
  renderChatHeader();
  $('chatMessages').innerHTML = '<div class="chat-empty">Chargement…</div>';
  chatPoll(true);
  $('chatInput').focus();
}

/* --- suppression d'un message (menu comme WhatsApp) --- */
let chatMenuSeq = null;

function closeChatMenu() {
  const menu = $('chatMsgMenu');
  if (menu) menu.classList.add('d-none');
  chatMenuSeq = null;
}

$('chatMessages').addEventListener('click', e => {
  const b = e.target.closest('[data-chat-menu]');
  if (!b) return;

  e.stopPropagation();

  const menu = $('chatMsgMenu');
  const rect = b.getBoundingClientRect();

  chatMenuSeq = Number(b.dataset.chatMenu);
  $('chatMenuAll').classList.toggle('d-none', b.dataset.mine !== '1' || b.dataset.deleted === '1');
  menu.classList.remove('d-none');

  const w = menu.offsetWidth;
  const h = menu.offsetHeight;

  menu.style.left = Math.max(8, Math.min(rect.right - w, window.innerWidth - w - 8)) + 'px';
  menu.style.top = Math.max(8, Math.min(rect.bottom + 4, window.innerHeight - h - 8)) + 'px';
});

document.addEventListener('click', e => { if (!e.target.closest('#chatMsgMenu')) closeChatMenu(); });
document.addEventListener('keydown', e => { if (e.key === 'Escape') closeChatMenu(); });
$('chatMessages').addEventListener('scroll', closeChatMenu);

$('chatMsgMenu').addEventListener('click', e => {
  const item = e.target.closest('[data-del]');
  if (!item || chatMenuSeq === null) return;

  const seq = chatMenuSeq;
  const scope = item.dataset.del;

  closeChatMenu();

  confirmRun({
    title: scope === 'all' ? 'Supprimer pour tous' : 'Supprimer pour moi',
    message: scope === 'all'
      ? 'Supprimer ce message pour tout le monde ?\nIl sera remplacé par « Ce message a été supprimé » et le fichier joint sera effacé.'
      : 'Supprimer ce message pour vous seulement ?\nLes autres participants le verront toujours.',
    yes: 'Supprimer',
    no: 'Annuler',
    danger: true
  }, () => server('deleteChatMessage', seq, scope)
    .then(r => { toast(r.message); return chatPoll(true); })
    .catch(err => { if (!handleSessionError(err)) toast(err.message, true); }));
});

/* --- fichiers --- */
function chatFetchFile(seq) {
  if (CHAT.files[seq]) return Promise.resolve(CHAT.files[seq]);

  return server('getChatFile', seq).then(r => {
    const bin = atob(r.data);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);

    return (CHAT.files[seq] = {
      url: URL.createObjectURL(new Blob([bytes], { type: r.type })),
      name: r.name,
      type: r.type
    });
  });
}

function chatSetFile(file) {
  if (!file) return;

  const ext = (file.name.split('.').pop() || '').toLowerCase();

  if (CHAT_BLOCKED.includes(ext)) {
    toast(`Ce type de fichier n’est pas autorisé (.${ext}).`, true);
    return;
  }
  if (file.size > CHAT_MAX_FILE) {
    toast('Fichier trop volumineux (15 Mo maximum).', true);
    return;
  }
  if (!file.size) {
    toast('Le fichier est vide.', true);
    return;
  }

  CHAT.pendingFile = file;
  $('chatFileChip').innerHTML = `
    <i class="bi ${chatFileIcon(file.type, file.name)}"></i>
    <span class="name">${esc(file.name)} <span class="text-muted">(${esc(chatSize(file.size))})</span></span>
    <button type="button" class="btn-close" id="chatFileClear" aria-label="Retirer le fichier"></button>`;
  $('chatFileChip').classList.remove('d-none');
}

function chatClearFile() {
  CHAT.pendingFile = null;
  $('chatFile').value = '';
  $('chatFileChip').classList.add('d-none');
}

const chatReadFile = file => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result).split(',')[1] || '');
  reader.onerror = () => reject(new Error('Lecture du fichier impossible.'));
  reader.readAsDataURL(file);
});

const CHAT_SINGLE_MAX = 3 * 1024 * 1024; // jusqu'à 3 Mo : un seul appel ; au-delà : par morceaux

/** Met à jour la barre de progression d'un envoi sans reconstruire la conversation. */
function chatProgress(item, pct, label, instant) {
  item.pct = pct;
  item.label = label;

  const bar = document.querySelector(`[data-prog="${item.id}"]`);
  const txt = document.querySelector(`[data-progtxt="${item.id}"]`);

  if (bar) {
    bar.style.transition = instant ? 'width .25s ease' : 'width 6s ease-out';
    bar.style.width = pct + '%';
  }
  if (txt) txt.textContent = label;
}

/** Petit fichier : un seul appel serveur, progression estimée. */
async function chatUploadSingle(file, item, conv, text) {
  chatProgress(item, 2, 'Envoi du fichier…', true);
  const data = await chatReadFile(file);
  chatProgress(item, 90, 'Envoi du fichier…', false);

  return server('sendChatMessage', {
    conv, text,
    file: { name: file.name, type: file.type || 'application/octet-stream', data }
  });
}

/** Gros fichier : morceaux de 3 Mo, progression réelle, annulation possible. */
async function chatUploadChunked(file, item, conv, text) {
  const size = file.size;
  const label = pct => `Envoi du fichier… ${Math.round(pct)} %`;

  chatProgress(item, 0, label(0), true);

  let up;

  try {
    up = await server('chatUploadStart', { conv, text, name: file.name, type: file.type || 'application/octet-stream', size });
  } catch (e) {
    // Autorisation « services externes » pas encore accordée : repli sur l'envoi en un seul bloc
    if (!/UrlFetchApp|autorisation|permission|authoriz|external_request/i.test(e.message)) throw e;

    item.cancelable = false;
    return chatUploadSingle(file, item, conv, text);
  }

  item.cancelable = true;

  let offset = 0;

  while (offset < size) {
    if (item.cancelled) throw new Error('Envoi annulé.');

    const len = Math.min(up.chunk, size - offset);
    const b64 = await chatReadFile(file.slice(offset, offset + len));

    // pendant l'envoi du morceau, la barre avance doucement vers la fin de ce morceau
    chatProgress(item, Math.min(99, (offset + len * 0.9) / size * 100), label(offset / size * 100), false);

    let r;
    let tries = 0;

    while (true) {
      try {
        r = await server('chatUploadChunk', up.uploadId, offset, b64);
        break;
      } catch (e) {
        if (item.cancelled || ++tries > 2 || NO_RETRY.test(e.message)) throw e;
        await new Promise(res => setTimeout(res, 1000 * tries));
      }
    }

    if (!(r.received > offset)) throw new Error('Envoi interrompu, réessayez.');

    offset = r.received;
    chatProgress(item, offset / size * 100, label(offset / size * 100), true);
  }

  item.cancelable = false;
  chatProgress(item, 100, 'Finalisation…', true);

  return server('chatUploadFinish', up.uploadId);
}

/** Message envoyé : affiché tout de suite (sans attendre la prochaine synchronisation). */
function chatConfirmSent(state, conv, item, r, file) {
  if (state !== CHAT) return;

  if (conv === CHAT.conv && r && r.seq && !CHAT.msgs.some(m => m.seq === r.seq)) {
    if (file && CHAT_IMAGES.includes(file.type) && file.size < 8 * 1048576) {
      CHAT.files[r.seq] = { url: URL.createObjectURL(file), name: file.name, type: file.type };
    }

    CHAT.msgs.push({
      seq: r.seq, t: r.t || Date.now(), from: APP.user.username, fromName: APP.user.name,
      deleted: false, text: item.text, file: item.file,
      rd: 0, rt: conv === 'ALL' ? (CHAT.users || []).length : 1
    });
    CHAT.lastSeq = r.seq;
    CHAT.sig = '';
  }

  renderChatMessages(true);
  chatPoll(true); // état exact (lu / non lu) dès que possible
}

/* --- envoi --- */
function chatSend() {
  if (CHAT.sending) return;

  const text = $('chatInput').value.trim();
  const file = CHAT.pendingFile;

  if (!text && !file) return;

  CHAT.sending = true;
  $('chatSend').disabled = true;

  const conv = CHAT.conv;
  const state = CHAT;
  const item = {
    id: 'u' + Date.now() + Math.random().toString(36).slice(2, 6),
    t: Date.now(), text, pct: 0, label: '', cancelable: false, cancelled: false,
    file: file ? { name: file.name, type: file.type, size: file.size } : null
  };

  CHAT.pending.push(item);
  $('chatInput').value = '';
  $('chatInput').style.height = '';
  chatClearFile();
  renderChatMessages(true);

  const job = !file
    ? server('sendChatMessage', { conv, text, file: null })
    : file.size <= CHAT_SINGLE_MAX
      ? chatUploadSingle(file, item, conv, text)
      : chatUploadChunked(file, item, conv, text);

  job
    .then(r => {
      state.pending = state.pending.filter(p => p !== item);
      chatConfirmSent(state, conv, item, r, file);
    })
    .catch(e => {
      state.pending = state.pending.filter(p => p !== item);

      if (item.cancelled) toast('Envoi annulé.');
      else if (!handleSessionError(e)) {
        toast(e.message, true);
        if (state === CHAT && !$('chatInput').value) $('chatInput').value = text; // le texte n'est pas perdu
      }

      if (state === CHAT) renderChatMessages(true);
    })
    .finally(() => {
      state.sending = false;
      $('chatSend').disabled = false;
    });
}

/* --- événements --- */
$('chatList').addEventListener('click', e => {
  const el = e.target.closest('[data-conv]');
  if (el) openChatConv(el.dataset.conv);
});

$('chatList').addEventListener('keydown', e => {
  if (e.key !== 'Enter' && e.key !== ' ') return;
  const el = e.target.closest('[data-conv]');
  if (el) { e.preventDefault(); openChatConv(el.dataset.conv); }
});

$('chatBack').addEventListener('click', () => $('chatShell').classList.remove('chat-open'));

$('chatMessages').addEventListener('click', e => {
  const cancel = e.target.closest('[data-chat-cancel]');

  if (cancel) {
    const it = CHAT.pending.find(p => p.id === cancel.dataset.chatCancel);
    if (it) it.cancelled = true;
    cancel.disabled = true;
    cancel.textContent = 'Annulation…';
    return;
  }

  const btn = e.target.closest('[data-chat-act]');
  if (!btn) return;

  const seq = Number(btn.dataset.seq);
  const act = btn.dataset.chatAct;

  btn.disabled = true;

  chatFetchFile(seq)
    .then(f => {
      if (act === 'download') {
        const a = document.createElement('a');
        a.href = f.url;
        a.download = f.name;
        document.body.appendChild(a);
        a.click();
        a.remove();
      } else {
        renderChatMessages(false);
      }
    })
    .catch(err => { if (!handleSessionError(err)) toast(err.message, true); })
    .finally(() => { btn.disabled = false; });
});

$('chatAttach').addEventListener('click', () => $('chatFile').click());
$('chatFile').addEventListener('change', () => chatSetFile($('chatFile').files[0]));
$('chatFileChip').addEventListener('click', e => { if (e.target.id === 'chatFileClear') chatClearFile(); });
$('chatSend').addEventListener('click', chatSend);

$('chatInput').addEventListener('keydown', e => {
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    chatSend();
  }
});

$('chatInput').addEventListener('input', () => {
  const el = $('chatInput');
  el.style.height = 'auto';
  el.style.height = Math.min(el.scrollHeight, 120) + 'px';
});

// Glisser-déposer d'un fichier dans la conversation
$('chatMessages').addEventListener('dragover', e => e.preventDefault());
$('chatMessages').addEventListener('drop', e => {
  e.preventDefault();
  if (e.dataTransfer.files && e.dataTransfer.files[0]) chatSetFile(e.dataTransfer.files[0]);
});

document.querySelector('[data-bs-target="#chatPane"]').addEventListener('shown.bs.tab', () => {
  renderChatList();
  renderChatHeader();
  chatPoll(true);
  $('chatInput').focus({ preventScroll: true });
});

// Actualisation : 3 s sur le menu Chat, 15 s en arrière-plan (pastille de messages non lus)
setInterval(() => {
  if (!APP.token || !APP.user) return;

  CHAT.ticks++;

  if (chatActive()) {
    // 3 s en conversation ; 9 s après 90 s sans action ni nouveau message (le serveur répond vite quand rien ne change)
    const quiet = Date.now() - Math.max(lastInteract, CHAT.lastChange || 0) > 90000;
    if (!quiet || CHAT.ticks % 3 === 0) chatPoll(false);
  } else if (CHAT.ticks % CHAT_BG_EVERY === 0) {
    chatPoll(false);
  }
}, CHAT_POLL_MS);

document.addEventListener('visibilitychange', () => { if (!document.hidden) chatPoll(false); });

resetChat();

/* ===================================================================
 * Ligne sélectionnée dans tous les tableaux : clic ou flèches ↑ ↓,
 * surlignage aux couleurs de l'application, conservé quand le tableau est actualisé.
 * ================================================================= */
const ROW_SELECTED = {};            // identifiant du tableau → clé de la ligne sélectionnée

/** Une ligne de données (pas le détail déplié, ni le message « Aucun… » sur toute la largeur). */
const rowSelectable = tr =>
  !!tr && !!tr.parentElement && tr.parentElement.tagName === 'TBODY' &&
  !tr.classList.contains('day-detail') &&
  !(tr.cells.length === 1 && tr.cells[0].colSpan > 1);

/** Clé stable d'une ligne : texte de ses deux premières cellules (numéro, date, nom…). */
const rowKey = tr => Array.from(tr.cells).slice(0, 2)
  .map(c => c.textContent.replace(/\s+/g, ' ').trim()).join('|').slice(0, 120);

function rowTableId(tbody) {
  if (tbody.id) return tbody.id;

  if (!tbody.dataset.rowTable) {
    tbody.dataset.rowTable = 'tbody' + Array.from(document.querySelectorAll('tbody')).indexOf(tbody);
  }
  return tbody.dataset.rowTable;
}

function selectRow(tr, focus) {
  const tbody = tr.parentElement;

  tbody.querySelectorAll('tr.row-selected').forEach(r => {
    r.classList.remove('row-selected');
    r.removeAttribute('aria-selected');
  });

  tr.classList.add('row-selected');
  tr.setAttribute('aria-selected', 'true');
  tr.tabIndex = -1;
  ROW_SELECTED[rowTableId(tbody)] = rowKey(tr);

  if (focus) tr.focus({ preventScroll: true });
}

/** Après une actualisation du tableau, la ligne sélectionnée est surlignée à nouveau. */
function restoreRowSelection(tbody) {
  const key = ROW_SELECTED[rowTableId(tbody)];
  if (!key) return;

  const tr = Array.from(tbody.children).find(r => rowSelectable(r) && rowKey(r) === key);

  if (tr) {
    tr.classList.add('row-selected');
    tr.setAttribute('aria-selected', 'true');
    tr.tabIndex = -1;
  }
}

document.addEventListener('click', e => {
  const tr = e.target.closest('tbody > tr');
  if (!rowSelectable(tr) || !tr.closest('.table')) return;

  // Sur un bouton ou un champ, on surligne la ligne sans voler le focus
  const interactive = e.target.closest('a, button, input, select, textarea, label');
  selectRow(tr, !interactive);
});

document.addEventListener('keydown', e => {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;

  const tr = e.target.closest && e.target.closest('tbody > tr');
  if (!rowSelectable(tr) || e.target !== tr) return;       // seulement quand la ligne elle-même a le focus

  const rows = Array.from(tr.parentElement.children).filter(rowSelectable);
  const next = rows[rows.indexOf(tr) + (e.key === 'ArrowDown' ? 1 : -1)];

  if (next) {
    e.preventDefault();
    selectRow(next, true);
    next.scrollIntoView({ block: 'nearest' });
  }
});

document.querySelectorAll('tbody[id]').forEach(tb => {
  new MutationObserver(() => restoreRowSelection(tb)).observe(tb, { childList: true });
});

showLogin();
