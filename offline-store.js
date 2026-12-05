/**
 * Stockage local de l'appareil (IndexedDB) pour le mode hors ligne.
 *  - reads : copie des dernières lectures serveur (stock, factures, clients, tableau de bord, détails de facture…)
 *  - creds : un enregistrement par compte déjà connecté une fois sur cet appareil.
 *            Le mot de passe n'est JAMAIS conservé : seulement une empreinte PBKDF2 (sel aléatoire) calculée sur l'appareil,
 *            plus le jeton d'appareil donné par le serveur pour rouvrir une session au retour d'Internet.
 */
const OFFSTORE = (() => {
  const DB_NAME = 'mp_offline_db';
  const DB_VER = 1;
  const PBKDF2_ITER = 150000;
  const FAIL_KEY = 'mp_offauth_fail_v1';
  const MAX_FAILS = 5;
  const LOCK_MS = 5 * 60 * 1000;
  const KEEP = { getInvoiceDetails: 150, getProformaDetails: 80, getDailyAdvanceReport: 20 };

  const hasIDB = typeof indexedDB !== 'undefined';
  const hasCrypto = !!(window.crypto && crypto.subtle);
  let dbPromise = null;

  function open() {
    if (!hasIDB) return Promise.reject(new Error('IndexedDB indisponible'));
    if (dbPromise) return dbPromise;

    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);

      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('reads')) db.createObjectStore('reads', { keyPath: 'k' });
        if (!db.objectStoreNames.contains('creds')) db.createObjectStore('creds', { keyPath: 'username' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => { dbPromise = null; reject(req.error); };
    });

    return dbPromise;
  }

  function run(store, mode, fn) {
    return open().then(db => new Promise((resolve, reject) => {
      const tx = db.transaction(store, mode);
      const st = tx.objectStore(store);
      let out;

      try { out = fn(st); } catch (e) { reject(e); return; }

      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : out);
      tx.onerror = () => reject(tx.error);
      tx.onabort = () => reject(tx.error);
    }));
  }

  const get = (store, key) => run(store, 'readonly', st => st.get(key));
  const put = (store, val) => run(store, 'readwrite', st => st.put(val));
  const del = (store, key) => run(store, 'readwrite', st => st.delete(key));
  const all = store => run(store, 'readonly', st => st.getAll());

  /* ---------- copie locale des lectures ---------- */
  const keyOf = (user, fn, args) => `${user}|${fn}|${JSON.stringify(args || [])}`;
  const latestKey = (user, fn) => `${user}|${fn}|*`;

  async function putRead(user, fn, args, value) {
    const t = Date.now();

    await put('reads', { k: keyOf(user, fn, args), u: user, fn, t, v: value });
    if (fn === 'getDailyAdvanceReport') await put('reads', { k: latestKey(user, fn), u: user, fn, t, v: value });

    if (KEEP[fn]) prune(user, fn, KEEP[fn]).catch(() => {});
  }

  async function getRead(user, fn, args) {
    let rec = await get('reads', keyOf(user, fn, args));

    // Tableau de bord : si la période demandée n'est pas en mémoire, on prend la dernière consultée
    if (!rec && fn === 'getDailyAdvanceReport') rec = await get('reads', latestKey(user, fn));

    return rec ? { value: rec.v, t: rec.t } : null;
  }

  /** Date d'enregistrement d'une lecture (0 si absente). */
  async function readAge(user, fn, args) {
    const rec = await get('reads', keyOf(user, fn, args));
    return rec ? rec.t : 0;
  }

  async function prune(user, fn, max) {
    const rows = (await all('reads')).filter(r => r.u === user && r.fn === fn && !r.k.endsWith('|*'));
    if (rows.length <= max) return;

    rows.sort((a, b) => a.t - b.t);
    await run('reads', 'readwrite', st => { rows.slice(0, rows.length - max).forEach(r => st.delete(r.k)); });
  }

  async function clearReads(user) {
    const rows = (await all('reads')).filter(r => r.u === user);
    await run('reads', 'readwrite', st => { rows.forEach(r => st.delete(r.k)); });
  }

  /* ---------- comptes (connexion hors ligne) ---------- */
  const enc = new TextEncoder();
  const toB64 = buf => btoa(String.fromCharCode(...new Uint8Array(buf)));
  const fromB64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));

  async function derive(password, salt, iter) {
    const key = await crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveBits']);
    return toB64(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: iter }, key, 256));
  }

  function sameStr(a, b) {
    if (a.length !== b.length) return false;
    let d = 0;
    for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
    return d === 0;
  }

  /** Après une connexion réussie en ligne : retient l'empreinte du mot de passe et le jeton d'appareil. */
  async function saveCreds(username, password, user, extra) {
    if (!hasCrypto) return false;

    const salt = crypto.getRandomValues(new Uint8Array(16));
    const hash = await derive(password, salt, PBKDF2_ITER);

    await put('creds', {
      username,
      user,
      salt: toB64(salt),
      iter: PBKDF2_ITER,
      hash,
      stamp: (extra && extra.stamp) || '',
      deviceToken: (extra && extra.deviceToken) || '',
      savedAt: Date.now()
    });

    return true;
  }

  const getCreds = username => get('creds', username);
  const hasAnyCreds = async () => (await all('creds')).length > 0;

  async function patchCreds(username, patch) {
    const rec = await get('creds', username);
    if (rec) await put('creds', { ...rec, ...patch });
  }

  /** Oublie un compte sur cet appareil (compte bloqué ou mot de passe changé ailleurs). */
  async function forget(username) {
    await del('creds', username);
    await clearReads(username);
  }

  /* ---------- limite d'essais hors ligne ---------- */
  function failState() {
    try { return JSON.parse(localStorage.getItem(FAIL_KEY) || '{}') || {}; } catch (e) { return {}; }
  }

  function lockedFor(username) {
    const s = failState()[username];
    return s && s.n >= MAX_FAILS && Date.now() - s.t < LOCK_MS ? Math.ceil((LOCK_MS - (Date.now() - s.t)) / 60000) : 0;
  }

  function noteFail(username, ok) {
    try {
      const s = failState();

      if (ok) delete s[username];
      else {
        const cur = s[username];
        s[username] = { n: cur && Date.now() - cur.t < LOCK_MS ? cur.n + 1 : 1, t: Date.now() };
      }

      localStorage.setItem(FAIL_KEY, JSON.stringify(s));
    } catch (e) { /* sans importance */ }
  }

  /**
   * Vérifie l'identifiant et le mot de passe sur l'appareil.
   * Renvoie { creds } si correct, sinon lance une erreur avec le message à afficher.
   */
  async function verify(username, password) {
    if (!hasCrypto || !hasIDB) throw new Error('Connexion hors ligne indisponible sur ce navigateur (HTTPS requis).');

    const wait = lockedFor(username);
    if (wait) throw new Error(`Trop de tentatives. Réessayez dans ${wait} minute(s).`);

    const rec = await getCreds(username);

    if (!rec) {
      throw new Error('Ce compte n\u2019a pas encore été utilisé sur cet appareil : connectez-vous une première fois avec Internet.');
    }

    const hash = await derive(password, fromB64(rec.salt), rec.iter || PBKDF2_ITER);
    const ok = sameStr(hash, rec.hash);

    noteFail(username, ok);
    if (!ok) throw new Error('Identifiant ou mot de passe incorrect.');

    return { creds: rec };
  }

  return {
    available: hasIDB,
    canLoginOffline: hasIDB && hasCrypto,
    putRead, getRead, readAge, clearReads,
    saveCreds, getCreds, patchCreds, forget, hasAnyCreds, verify
  };
})();
