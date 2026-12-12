// LABUM Awards — service worker: deixa o site instalável, abre a última versão mesmo sem internet
// e guarda as fotos e vídeos do formulário para não precisar baixar de novo.
// A página sempre tenta a rede primeiro, então atualizações na Vercel chegam na hora.
const CACHE = "labum-v17";
const MEDIA = "labum-media-v1";      // fotos (a=img) e vídeos (a=pubmedia): o endereço muda quando a mídia muda
self.addEventListener("install", e => { e.waitUntil(caches.open(CACHE).then(c => c.addAll(["/"])).catch(() => {})); self.skipWaiting(); });
self.addEventListener("activate", e => { e.waitUntil(caches.keys().then(ks => Promise.all(ks.filter(k => k !== CACHE && k !== MEDIA).map(k => caches.delete(k)))).then(() => self.clients.claim())); });
self.addEventListener("fetch", e => {
  const req = e.request; const url = new URL(req.url);
  if (req.method !== "GET" || url.origin !== location.origin) return;
  if (url.pathname === "/api/labum") {
    const a = url.searchParams.get("a");
    if (a === "img" || a === "pubmedia") {
      // mídia: primeiro o que já está guardado, senão baixa e guarda
      e.respondWith(caches.open(MEDIA).then(c => c.match(req).then(hit => hit || fetch(req).then(r => { if (r.ok) c.put(req, r.clone()).catch(() => {}); return r; }))));
    }
    return; // votos e painel: sempre direto no servidor
  }
  if (url.pathname.startsWith("/api/")) return;
  if (req.mode === "navigate") {
    // só guarda a página inicial (nunca a 404 nem outra página) como cópia para usar sem internet
    e.respondWith(fetch(req).then(r => { if (r.ok && (url.pathname === "/" || url.pathname === "/index.html")) { const copy = r.clone(); caches.open(CACHE).then(c => c.put("/", copy)); } return r; }).catch(() => caches.match("/")));
  }
});
