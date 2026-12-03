const CACHE='bc-v148';
const FICHIERS=['./','./index.html','./manifest.webmanifest','./icon-192.png','./icon-512.png','./confidentialite.html','./supprimer-compte.html','./conditions.html','./guide.html','./mentions-legales.html','./guide/01-bienvenue.jpg','./guide/02-accueil.jpg','./guide/03-menu-partie.jpg','./guide/04-reglages-avances.jpg','./guide/05-encheres-couleur.jpg','./guide/06-encheres-valeur.jpg','./guide/07-jouer-coach.jpg','./guide/08-resultat.jpg','./guide/09-historique.jpg','./guide/10-quiz.jpg','./guide/11-donne-commentee.jpg','./guide/12-boutique.jpg','./guide/13-abonnement.jpg','./guide/14-donne-du-jour.jpg','./guide/15-compte.jpg','./guide/16-connexion.jpg','./guide/17-lien-email.jpg','./guide/18-en-ligne.jpg','./guide/19-table-amis.jpg','./guide/20-partie-en-ligne.jpg','./guide/21-joueurs-table.jpg'];
// cache:'reload' : une nouvelle version prend des fichiers frais, jamais une copie gardée par le navigateur
self.addEventListener('install',e=>{e.waitUntil(caches.open(CACHE).then(c=>c.addAll(FICHIERS.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting()));});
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

// notifications d'invitation d'un ami (envoyées par le serveur via Firebase Cloud Messaging)
self.addEventListener('push',e=>{
  let d={};try{const j=e.data?e.data.json():{};d=j.data||j.notification||j||{};}catch(x){}
  const titre=d.titre||d.title||'Belote Contrée',texte=d.texte||d.body||'Un ami vous invite à jouer.';
  e.waitUntil(self.registration.showNotification(titre,{body:texte,icon:'icon-192.png',badge:'icon-192.png',tag:'invitation',renotify:true,data:{lien:d.lien||'./'}}));
});
self.addEventListener('notificationclick',e=>{
  e.notification.close();
  let lien='./';try{const u=new URL((e.notification.data&&e.notification.data.lien)||'./',self.location.origin);if(u.origin===self.location.origin)lien=u.href;}catch(x){}
  e.waitUntil(self.clients.matchAll({type:'window',includeUncontrolled:true}).then(cs=>{
    for(const c of cs){if(c.url.startsWith(self.location.origin)&&'navigate' in c)return c.navigate(lien).then(w=>w&&w.focus());}
    return self.clients.openWindow(lien);
  }));
});
