self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()));
self.addEventListener('fetch', event => {
  if (event.request.mode !== 'navigate') return;
  event.respondWith(fetch(event.request).catch(() => new Response(
    '<!doctype html><html lang="fr"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Codex à distance</title><h1>PC inaccessible</h1><p>Vérifie que le PC et Tailscale sont connectés, puis recharge cette page.</p></html>',
    {headers: {'Content-Type': 'text/html; charset=utf-8'}}
  )));
});
