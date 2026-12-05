/* Installation de l'application, mise à jour et enregistrement du service worker */
(() => {
  let deferredPrompt = null;
  const $ = id => document.getElementById(id);
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  function showInstall(on) {
    document.querySelectorAll('.js-install').forEach(b => b.classList.toggle('d-none', !on));
  }

  window.addEventListener('beforeinstallprompt', e => {
    e.preventDefault();
    deferredPrompt = e;
    if (!standalone) showInstall(true);
  });

  window.addEventListener('appinstalled', () => { deferredPrompt = null; showInstall(false); });

  document.addEventListener('click', async e => {
    const btn = e.target.closest('.js-install');
    if (!btn || !deferredPrompt) return;

    deferredPrompt.prompt();
    await deferredPrompt.userChoice.catch(() => {});
    deferredPrompt = null;
    showInstall(false);
  });

  // iPhone / iPad : pas d'invite automatique, on explique la manipulation
  const isIOS = /iphone|ipad|ipod/i.test(navigator.userAgent) && !window.MSStream;
  if (isIOS && !standalone) document.querySelectorAll('.js-ios-hint').forEach(el => el.classList.remove('d-none'));

  if (!('serviceWorker' in navigator)) return;

  // Rechargement seulement lors d'une MISE À JOUR (pas à la toute première installation)
  const hadController = !!navigator.serviceWorker.controller;
  let reloading = false;

  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (!hadController || reloading) return;
    reloading = true;
    window.location.reload();
  });

  function offerUpdate(worker) {
    const bar = $('updateBanner');
    if (!bar) return;

    bar.classList.remove('d-none');
    $('updateBtn').onclick = () => worker.postMessage('SKIP_WAITING');
  }

  window.addEventListener('load', () => {
    navigator.serviceWorker.register('sw.js').then(reg => {
      if (reg.waiting && navigator.serviceWorker.controller) offerUpdate(reg.waiting);

      reg.addEventListener('updatefound', () => {
        const w = reg.installing;
        if (!w) return;

        w.addEventListener('statechange', () => {
          if (w.state === 'installed' && navigator.serviceWorker.controller) offerUpdate(w);
        });
      });

      // Vérification d'une nouvelle version : à l'ouverture, puis toutes les heures si l'application reste ouverte
      setInterval(() => { if (navigator.onLine) reg.update().catch(() => {}); }, 3600 * 1000);
    }).catch(() => { /* HTTP simple ou navigateur ancien : l'application fonctionne, sans mode hors ligne complet */ });
  });
})();
