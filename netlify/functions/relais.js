/* Relais TURN pour le jeu en ligne — fonction Netlify, sans dépendance.
   Les parties en ligne passent en direct d'un appareil à l'autre (WebRTC). Sur certains réseaux (4G de certains
   opérateurs, réseaux d'entreprise), deux appareils ne peuvent pas se joindre directement : un relais TURN fait alors
   passer les messages. Ce serveur fournit au joueur connecté des identifiants temporaires (6 heures) du relais Cloudflare.
   Variables (Netlify) : TURN_KEY_ID et TURN_KEY_API_TOKEN (Cloudflare › Realtime › TURN Server). Sans elles, le jeu
   garde son fonctionnement habituel. */
const G = require('../commun/google.js');
const DUREE = 6 * 3600;
exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return G.rep(405, { ok: false });
  const id = process.env.TURN_KEY_ID, cle = process.env.TURN_KEY_API_TOKEN;
  if (!id || !cle) return G.rep(200, { ok: false, absent: true });
  let corps; try { corps = JSON.parse(event.body || '{}'); } catch (e) { return G.rep(400, { ok: false }); }
  try {
    if (!G.firebaseConfigure()) return G.rep(503, { ok: false });
    const joueur = await G.verifierJoueur(corps && corps.idToken);       // réservé aux joueurs connectés : le relais n'est pas ouvert à tous
    if (!joueur) return G.rep(401, { ok: false });
    const r = await fetch('https://rtc.live.cloudflare.com/v1/turn/keys/' + encodeURIComponent(id) + '/credentials/generate-ice-servers', {
      method: 'POST', headers: { Authorization: 'Bearer ' + cle, 'Content-Type': 'application/json' }, body: JSON.stringify({ ttl: DUREE }) });
    if (!r.ok) return G.rep(502, { ok: false });
    const j = await r.json();
    const ice = Array.isArray(j.iceServers) ? j.iceServers : (j.iceServers ? [j.iceServers] : []);
    if (!ice.length) return G.rep(502, { ok: false });
    return G.rep(200, { ok: true, iceServers: ice, expire: Date.now() + (DUREE - 600) * 1000 });
  } catch (e) { return G.rep(502, { ok: false }); }
};
