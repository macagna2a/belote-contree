const CACHE='bc-v93';
const FICHIERS=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./confidentialite.html','./supprimer-compte.html','./conditions.html'];
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FICHIERS)).then(()=>self.skipWaiting()));});
self.addEventListener('activate',e=>{e.waitUntil(caches.keys().then(ks=>Promise.all(ks.filter(k=>k!==CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()));});
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;            // achats, confirmations : jamais interceptés
  const u=new URL(e.request.url);
  if(u.origin!==location.origin)return;          // PeerJS et autres : réseau direct
  if(u.pathname.indexOf('/.netlify/')===0)return; // fonctions serveur : jamais en cache
  if(u.pathname.endsWith('/sw.js'))return;       // le navigateur gère lui-même sa mise à jour
  const jeu=/\/(index\.html)?$/.test(u.pathname);
  e.respondWith(
    // le jeu lui-même (accueil, liens d'invitation) est toujours servi depuis la copie locale ; les autres pages restent elles-mêmes
    caches.match((e.request.mode==='navigate'&&jeu)?'./index.html':e.request).then(r=>r||fetch(e.request).then(rep=>{
      // on ne garde que les vraies réponses : une erreur 404 mise en cache resterait servie indéfiniment
      if(rep&&rep.ok&&rep.type==='basic'){const cl=rep.clone();caches.open(CACHE).then(c=>c.put(e.request,cl)).catch(()=>{});}
      return rep;
    }).catch(()=>(e.request.mode==='navigate'&&jeu)?caches.match('./index.html'):Response.error()))
  );
});
