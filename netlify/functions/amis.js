/* Amis et invitations — fonction Netlify, sans dépendance.
   Chaque joueur connecté reçoit un « code ami » à 6 caractères. En le donnant à quelqu'un, celui-ci l'ajoute :
   l'amitié est réciproque. On peut ensuite inviter un ami à sa table : l'invitation est enregistrée (il la voit
   en ouvrant le jeu) et, s'il a accepté les notifications, son téléphone reçoit une notification.
   Toutes les données sont lues et écrites par ce serveur uniquement (collections « amis » et « codesAmi »).

   Actions (POST, avec idToken) :
     etat     { prenom }                 → { code, amis:[{uid,prenom}], invitations:[…] }
     ajouter  { code }                   → ajoute l'ami (des deux côtés)
     retirer  { uid }                    → retire l'ami (des deux côtés)
     jeton    { jeton }                  → enregistre ce téléphone pour les notifications (jeton Firebase Cloud Messaging)
     inviter  { uid, table, ouverte }    → invite un ami à sa table
     vu       {}                         → efface les invitations reçues
   Variables : FIREBASE_SA_EMAIL, FIREBASE_SA_KEY (le même compte de service que les comptes joueurs). */
const G = require('../commun/google.js');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';     // sans 0/O, 1/I/L : lisible à voix haute
const MAX_AMIS = 100, MAX_JETONS = 5, MAX_INVIT = 10, VALIDITE_INVIT = 2 * 3600000, MAX_ENVOIS_HEURE = 30;
const propre = (s, n) => String(s || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);

function vide() { return { code: '', prenom: '', liste: [], jetons: [], invitations: [], envois: [] }; }
function normal(d) {
  const v = vide(); if (!d || typeof d !== 'object') return v;
  v.code = typeof d.code === 'string' ? d.code : '';
  v.prenom = propre(d.prenom, 14);
  v.liste = Array.isArray(d.liste) ? d.liste.filter((x) => typeof x === 'string').slice(0, MAX_AMIS) : [];
  v.jetons = Array.isArray(d.jetons) ? d.jetons.filter((x) => typeof x === 'string').slice(-MAX_JETONS) : [];
  const t = Date.now();
  v.invitations = Array.isArray(d.invitations) ? d.invitations.filter((x) => x && typeof x === 'object' && t - (+x.le || 0) < VALIDITE_INVIT).slice(-MAX_INVIT) : [];
  v.envois = Array.isArray(d.envois) ? d.envois.filter((x) => t - (+x || 0) < 3600000) : [];
  return v;
}
async function nouveauCode(acces, uid) {
  for (let essai = 0; essai < 8; essai++) {
    let c = ''; const r = require('crypto').randomBytes(6);
    for (let i = 0; i < 6; i++) c += ALPHABET[r[i] % ALPHABET.length];
    const pris = await G.lireDoc(acces, 'codesAmi', c);
    if (!pris) { await G.ecrireDoc(acces, 'codesAmi', c, { uid }); return c; }
  }
  throw new Error('code');
}
async function envoyerNotif(jetons, titre, texte, lien) {
  const morts = [];
  if (!jetons.length) return { envoyes: 0, morts };
  let acces;
  try { acces = await G.jetonService(process.env.FIREBASE_SA_EMAIL, process.env.FIREBASE_SA_KEY, 'https://www.googleapis.com/auth/firebase.messaging'); }
  catch (e) { return { envoyes: 0, morts, erreur: 'cle' }; }
  let envoyes = 0;
  for (const jeton of jetons) {
    const r = await fetch('https://fcm.googleapis.com/v1/projects/' + encodeURIComponent(G.PROJET) + '/messages:send', {
      method: 'POST', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' },
      body: JSON.stringify({ message: { token: jeton, data: { titre, texte, lien }, webpush: { headers: { Urgency: 'high', TTL: '7200' } } } }),
    });
    if (r.ok) envoyes++;
    else if (r.status === 404 || r.status === 400) morts.push(jeton);       // téléphone désinscrit : on l'oublie
  }
  return { envoyes, morts };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return G.rep(405, { ok: false });
  let corps; try { corps = JSON.parse(event.body || '{}'); } catch (e) { return G.rep(400, { ok: false, message: 'Demande illisible.' }); }
  if (!corps || typeof corps !== 'object') return G.rep(400, { ok: false, message: 'Demande illisible.' });
  if (!G.firebaseConfigure()) return G.rep(503, { ok: false, message: 'Les comptes ne sont pas encore activés sur le serveur.' });
  try {
    const joueur = await G.verifierJoueur(corps.idToken);
    if (!joueur) return G.rep(401, { ok: false, message: 'Connexion expirée : reconnectez-vous.' });
    const acces = await G.jetonFirebase(), moi = joueur.uid;
    const lire = async (uid) => normal(await G.lireDoc(acces, 'amis', uid));
    const ecrire = (uid, d) => G.ecrireDoc(acces, 'amis', uid, d);
    const fiche = async (d) => Promise.all(d.liste.map(async (uid) => { const a = await lire(uid); return { uid, prenom: a.prenom || 'Joueur' }; }));
    let m = await lire(moi);
    if (corps.prenom) m.prenom = propre(corps.prenom, 14);
    if (!m.code) { m.code = await nouveauCode(acces, moi); await ecrire(moi, m); }

    if (corps.action === 'etat') {
      if (corps.prenom) await ecrire(moi, m);
      return G.rep(200, { ok: true, code: m.code, amis: await fiche(m), invitations: m.invitations });
    }
    if (corps.action === 'ajouter') {
      const code = String(corps.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
      const lien = code.length === 6 ? await G.lireDoc(acces, 'codesAmi', code) : null;
      if (!lien || !lien.uid) return G.rep(200, { ok: false, message: 'Code ami inconnu.' });
      if (lien.uid === moi) return G.rep(200, { ok: false, message: 'C\'est votre propre code.' });
      const lui = await lire(lien.uid);
      if (m.liste.length >= MAX_AMIS || lui.liste.length >= MAX_AMIS) return G.rep(200, { ok: false, message: 'Liste d\'amis pleine.' });
      if (!m.liste.includes(lien.uid)) m.liste.push(lien.uid);
      if (!lui.liste.includes(moi)) { lui.liste.push(moi); await ecrire(lien.uid, lui); }
      await ecrire(moi, m);
      return G.rep(200, { ok: true, ajoute: lui.prenom || 'Joueur', amis: await fiche(m) });
    }
    if (corps.action === 'retirer') {
      const uid = String(corps.uid || '');
      m.liste = m.liste.filter((x) => x !== uid); await ecrire(moi, m);
      if (uid && /^[A-Za-z0-9_-]{1,128}$/.test(uid)) { const lui = await lire(uid); if (lui.liste.includes(moi)) { lui.liste = lui.liste.filter((x) => x !== moi); await ecrire(uid, lui); } }
      return G.rep(200, { ok: true, amis: await fiche(m) });
    }
    if (corps.action === 'jeton') {
      const j = String(corps.jeton || '');
      if (!/^[A-Za-z0-9_:\-]{20,4096}$/.test(j)) return G.rep(400, { ok: false });
      m.jetons = m.jetons.filter((x) => x !== j).concat([j]).slice(-MAX_JETONS); await ecrire(moi, m);
      return G.rep(200, { ok: true });
    }
    if (corps.action === 'vu') { m.invitations = []; await ecrire(moi, m); return G.rep(200, { ok: true }); }
    if (corps.action === 'inviter') {
      const uid = String(corps.uid || ''), table = String(corps.table || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12), ouverte = corps.ouverte === true;
      if (!m.liste.includes(uid)) return G.rep(200, { ok: false, message: 'Ce joueur n\'est pas dans vos amis.' });
      if (!table || (ouverte && !/^\d{1,2}$/.test(table))) return G.rep(400, { ok: false });
      if (m.envois.length >= MAX_ENVOIS_HEURE) return G.rep(200, { ok: false, message: 'Trop d\'invitations envoyées : réessayez dans une heure.' });
      const lui = await lire(uid);
      if (!lui.liste.includes(moi)) return G.rep(200, { ok: false, message: 'Ce joueur n\'est pas dans vos amis.' });
      const qui = m.prenom || 'Un ami';
      lui.invitations = lui.invitations.filter((x) => x.de !== moi).concat([{ de: moi, prenom: qui, table, ouverte, le: Date.now() }]).slice(-MAX_INVIT);
      const lien = 'https://belote-verveine.netlify.app/?' + (ouverte ? 'ouverte=' : 'table=') + table;
      const n = await envoyerNotif(lui.jetons, 'Belote Contrée', qui + ' vous invite à sa table. Touchez pour la rejoindre.', lien);
      if (n.morts.length) lui.jetons = lui.jetons.filter((x) => !n.morts.includes(x));
      await ecrire(uid, lui);
      m.envois.push(Date.now()); await ecrire(moi, m);
      return G.rep(200, { ok: true, notifie: n.envoyes > 0 });
    }
    return G.rep(400, { ok: false, message: 'Action inconnue.' });
  } catch (e) {
    return G.rep(502, { ok: false, message: 'Service momentanément indisponible. Réessayez plus tard.' });
  }
};
