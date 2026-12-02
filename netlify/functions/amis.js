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
     annuaire { cherche? }               → les joueurs qui ont un pseudo (sauf ceux qui ont choisi d'être masqués)
     demander { pseudo }                 → demande d'ami (l'autre l'accepte ou la refuse)
     repondre { uid, accepter }          → accepte ou refuse une demande reçue
     visible  { visible }                → apparaître ou non dans la liste des joueurs
     bloquer  { uid | pseudo }           → bloque un joueur : plus d'amitié, de demande ni d'invitation, chacun disparaît de la liste de l'autre
     debloquer { uid }                   → lève le blocage
   Variables : FIREBASE_SA_EMAIL, FIREBASE_SA_KEY (le même compte de service que les comptes joueurs). */
const G = require('../commun/google.js');

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';     // sans 0/O, 1/I/L : lisible à voix haute
const MAX_AMIS = 100, MAX_JETONS = 5, MAX_INVIT = 10, VALIDITE_INVIT = 2 * 3600000, MAX_ENVOIS_HEURE = 30;
const propre = (s, n) => String(s || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);
const MAX_RECHERCHES_HEURE = 20, MAX_DEMANDES = 30, MAX_ANNUAIRE = 200;
const cleEmail = (e) => { const v = String(e || '').trim().toLowerCase(); return /^[^\s@\/]{1,64}@[^\s@\/]{1,190}\.[a-z]{2,}$/.test(v) ? v : ''; };
// adresse à demi masquée pour reconnaître un ami sans l'exposer : « seb…@gmail.com »
const masquer = (e) => { const m = /^([^@]{1,3})[^@]*(@.+)$/.exec(String(e || '')); return m ? m[1] + '\u2026' + m[2] : ''; };

function vide() { return { code: '', prenom: '', pseudo: '', rappel: false, jours: {}, liste: [], jetons: [], invitations: [], envois: [], recherches: [], demandes: [], envoyees: [], bloques: [], bloquePar: [] }; }
function normal(d) {
  const v = vide(); if (!d || typeof d !== 'object') return v;
  v.code = typeof d.code === 'string' ? d.code : '';
  v.prenom = propre(d.prenom, 14);
  v.pseudo = propre(d.pseudo, 14);
  v.rappel = d.rappel === true;
  // résultats de la donne du jour : les 3 derniers jours seulement
  if (d.jours && typeof d.jours === 'object') { const garder = [G.jourParis(), G.jourParis(-1), G.jourParis(-2)];
    for (const k of Object.keys(d.jours)) if (garder.includes(k) && d.jours[k] && typeof d.jours[k] === 'object') v.jours[k] = { n: +d.jours[k].n || 0, pn: +d.jours[k].pn || 0, c: propre(d.jours[k].c, 16), r: d.jours[k].r === true }; }
  v.liste = Array.isArray(d.liste) ? d.liste.filter((x) => typeof x === 'string').slice(0, MAX_AMIS) : [];
  v.jetons = Array.isArray(d.jetons) ? d.jetons.filter((x) => typeof x === 'string').slice(-MAX_JETONS) : [];
  const t = Date.now();
  v.invitations = Array.isArray(d.invitations) ? d.invitations.filter((x) => x && typeof x === 'object' && t - (+x.le || 0) < VALIDITE_INVIT).slice(-MAX_INVIT) : [];
  v.envois = Array.isArray(d.envois) ? d.envois.filter((x) => t - (+x || 0) < 3600000) : [];
  v.recherches = Array.isArray(d.recherches) ? d.recherches.filter((x) => t - (+x || 0) < 3600000) : [];
  // demandes d'ami reçues (à accepter ou refuser) et envoyées (en attente)
  v.demandes = Array.isArray(d.demandes) ? d.demandes.filter((x) => x && typeof x === 'object' && typeof x.de === 'string').map((x) => ({ de: x.de, nom: propre(x.nom, 14), le: +x.le || 0 })).slice(-MAX_DEMANDES) : [];
  v.envoyees = Array.isArray(d.envoyees) ? d.envoyees.filter((x) => typeof x === 'string').slice(-MAX_AMIS) : [];
  // joueurs bloqués (avec leur nom, pour pouvoir les débloquer) et joueurs qui m'ont bloqué (jamais montrés)
  v.bloques = Array.isArray(d.bloques) ? d.bloques.filter((x) => x && typeof x === 'object' && typeof x.uid === 'string').map((x) => ({ uid: x.uid, nom: propre(x.nom, 14) })).slice(-200) : [];
  v.bloquePar = Array.isArray(d.bloquePar) ? d.bloquePar.filter((x) => typeof x === 'string').slice(-500) : [];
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

exports.envoyerNotif = envoyerNotif;
exports.normal = normal;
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
    const fiche = async (d) => {
      const fiches = await Promise.all(d.liste.map(async (uid) => ({ uid, a: await lire(uid) })));
      let infos = {}; try { infos = await G.infosUtilisateurs(acces, d.liste); } catch (e) { infos = {}; }
      return fiches.map(({ uid, a }) => { const i = infos[uid] || {}; const nom = a.pseudo || a.prenom || propre(String(i.nom || '').split(' ')[0], 14) || (i.email ? propre(i.email.split('@')[0], 14) : '') || 'Joueur';
        return { uid, prenom: nom, info: masquer(i.email) }; });
    };
    let m = await lire(moi);
    // demande d'ami : si l'autre m'a déjà demandé, on devient amis tout de suite
    const devenirAmis = async (uid, lui) => {
      if (!m.liste.includes(uid)) m.liste.push(uid);
      if (!lui.liste.includes(moi)) lui.liste.push(moi);
      m.demandes = m.demandes.filter((x) => x.de !== uid); m.envoyees = m.envoyees.filter((x) => x !== uid);
      lui.demandes = lui.demandes.filter((x) => x.de !== moi); lui.envoyees = lui.envoyees.filter((x) => x !== moi);
      await ecrire(uid, lui); await ecrire(moi, m);
    };
    const bloqueEntre = (lui, uid) => m.bloques.some((x) => x.uid === uid) || lui.bloques.some((x) => x.uid === moi);
    const demander = async (uid) => {
      const lui = await lire(uid);
      const nomLui = lui.pseudo || lui.prenom || 'Joueur';
      if (m.bloques.some((x) => x.uid === uid)) return G.rep(200, { ok: false, message: 'Vous avez bloqué ce joueur : débloquez-le d\'abord dans « Mes amis ».' });
      if (lui.bloques.some((x) => x.uid === moi)) return G.rep(200, { ok: true, envoyee: true, nom: nomLui });   // bloqué par lui : rien n'est transmis, sans le révéler
      if (m.liste.includes(uid) && lui.liste.includes(moi)) return G.rep(200, { ok: true, deja: true, nom: nomLui, amis: await fiche(m) });
      if (m.liste.length >= MAX_AMIS || lui.liste.length >= MAX_AMIS) return G.rep(200, { ok: false, message: 'Liste d\'amis pleine.' });
      if (m.demandes.some((x) => x.de === uid)) { await devenirAmis(uid, lui); return G.rep(200, { ok: true, accepte: true, nom: nomLui, amis: await fiche(m) }); }
      if (m.envoyees.includes(uid) && lui.demandes.some((x) => x.de === moi)) return G.rep(200, { ok: true, envoyee: true, nom: nomLui });
      if (m.envois.length >= MAX_ENVOIS_HEURE) return G.rep(200, { ok: false, message: 'Trop de demandes envoyées : réessayez dans une heure.' });
      if (lui.demandes.length >= MAX_DEMANDES) return G.rep(200, { ok: false, message: 'Ce joueur a trop de demandes en attente.' });
      const qui = m.pseudo || m.prenom || 'Un joueur';
      lui.demandes = lui.demandes.filter((x) => x.de !== moi).concat([{ de: moi, nom: qui, le: Date.now() }]).slice(-MAX_DEMANDES);
      const n = await envoyerNotif(lui.jetons, 'Belote Contrée', qui + ' vous demande en ami. Touchez pour répondre.', 'https://belote-verveine.netlify.app/?amis=1');
      if (n.morts.length) lui.jetons = lui.jetons.filter((x) => !n.morts.includes(x));
      await ecrire(uid, lui);
      if (!m.envoyees.includes(uid)) m.envoyees.push(uid);
      m.envois.push(Date.now()); await ecrire(moi, m);
      return G.rep(200, { ok: true, envoyee: true, nom: nomLui });
    };
    if (corps.prenom) m.prenom = propre(corps.prenom, 14);
    if (!m.code) { m.code = await nouveauCode(acces, moi); await ecrire(moi, m); }

    if (corps.action === 'etat') {
      if (corps.prenom) await ecrire(moi, m);
      let visible = true; if (m.pseudo) { const pd = await G.lireDoc(acces, 'pseudos', G.clePseudo(m.pseudo)).catch(() => null); visible = !(pd && pd.cache === true); }
      return G.rep(200, { ok: true, code: m.code, pseudo: m.pseudo, rappel: m.rappel, amis: await fiche(m), invitations: m.invitations, demandes: m.demandes, bloques: m.bloques, visible });
    }
    // résultat de la donne du jour (le premier essai seulement), pour le classement entre amis
    if (corps.action === 'jour') {
      const j = String(corps.jour || '');
      if (![G.jourParis(), G.jourParis(-1)].includes(j)) return G.rep(200, { ok: false, message: 'Donne trop ancienne.' });
      const n = parseInt(corps.n, 10), pn = parseInt(corps.pn, 10);
      if (!(n >= 0 && n <= 2000) || !(pn >= 0 && pn <= 300)) return G.rep(400, { ok: false });
      if (!m.jours[j]) { m.jours[j] = { n, pn, c: propre(corps.c, 16), r: corps.r === true }; await ecrire(moi, m); }
      return G.rep(200, { ok: true });
    }
    if (corps.action === 'classement') {
      const j = String(corps.jour || '');
      if (![G.jourParis(), G.jourParis(-1), G.jourParis(-2)].includes(j)) return G.rep(200, { ok: false, message: 'Donne trop ancienne.' });
      const amis = await fiche(m);
      const lignes = [{ nom: m.pseudo || m.prenom || 'Vous', moi: true, res: m.jours[j] || null }];
      for (const a of amis) { const f = await lire(a.uid); lignes.push({ nom: a.prenom, moi: false, res: f.jours[j] || null }); }
      lignes.sort((x, y) => (!!y.res - !!x.res) || (x.res && y.res ? (y.res.n - x.res.n) || (y.res.pn - x.res.pn) : 0));
      return G.rep(200, { ok: true, jour: j, lignes });
    }
    if (corps.action === 'rappel') {
      m.rappel = corps.actif === true; await ecrire(moi, m);
      return G.rep(200, { ok: true, rappel: m.rappel });
    }
    if (corps.action === 'pseudo') {
      const v = G.pseudoValide(corps.pseudo);
      if (!v.ok) return G.rep(200, { ok: false, message: v.message });
      const ancien = m.pseudo ? G.clePseudo(m.pseudo) : '';
      if (v.cle !== ancien) {
        const pris = await G.lireDoc(acces, 'pseudos', v.cle);
        if (pris && pris.uid !== moi) return G.rep(200, { ok: false, message: 'Ce pseudo est déjà pris : choisissez-en un autre.' });
        const vieux = ancien ? await G.lireDoc(acces, 'pseudos', ancien).catch(() => null) : null, cache = !!(vieux && vieux.cache === true);
        if (!pris && !(await G.creerDoc(acces, 'pseudos', v.cle, { uid: moi, pseudo: v.pseudo, cache }))) return G.rep(200, { ok: false, message: 'Ce pseudo est déjà pris : choisissez-en un autre.' });
        if (ancien) await G.supprimerDoc(acces, 'pseudos', ancien);
      } else { const pd = await G.lireDoc(acces, 'pseudos', v.cle).catch(() => null); await G.ecrireDoc(acces, 'pseudos', v.cle, { uid: moi, pseudo: v.pseudo, cache: !!(pd && pd.cache === true) }); }
      m.pseudo = v.pseudo; await ecrire(moi, m);
      return G.rep(200, { ok: true, pseudo: m.pseudo });
    }
    if (corps.action === 'ajouter') {
      let lien = null;
      if (corps.email) {                                  // par l'adresse e-mail de son compte joueur
        const e = cleEmail(corps.email);
        if (!e) return G.rep(200, { ok: false, message: 'Adresse e-mail invalide.' });
        if (m.recherches.length >= MAX_RECHERCHES_HEURE) return G.rep(200, { ok: false, message: 'Trop de recherches : réessayez dans une heure.' });
        m.recherches.push(Date.now()); await ecrire(moi, m);
        const u = await G.trouverUtilisateur(acces, e);
        if (!u) return G.rep(200, { ok: false, message: 'Aucun joueur n\'a encore de compte avec cette adresse. Demandez-lui de se connecter une première fois au jeu, ou envoyez-lui votre code.' });
        lien = { uid: u.uid };
      } else {
        // un pseudo, ou un code ami (6 caractères) : on essaie le pseudo d'abord, puis le code
        const terme = String(corps.pseudo || corps.code || '').slice(0, 40);
        const cle = G.clePseudo(terme);
        const p = cle.length >= 3 ? await G.lireDoc(acces, 'pseudos', cle) : null;
        if (p && p.uid) lien = { uid: p.uid };
        else {
          const code = terme.toUpperCase().replace(/[^A-Z0-9]/g, '');
          lien = code.length === 6 ? await G.lireDoc(acces, 'codesAmi', code) : null;
          if (lien) lien = { uid: lien.uid, parCode: true };
        }
        if (!lien || !lien.uid) return G.rep(200, { ok: false, message: corps.pseudo ? 'Aucun joueur avec ce pseudo ou ce code.' : 'Code ami inconnu.' });
      }
      if (lien.uid === moi) return G.rep(200, { ok: false, message: corps.email ? 'C\'est votre propre adresse.' : corps.pseudo ? 'C\'est vous !' : 'C\'est votre propre code.' });
      if (!lien.parCode) return demander(lien.uid);
      const lui = await lire(lien.uid);
      if (bloqueEntre(lui, lien.uid)) return G.rep(200, { ok: false, message: 'Ajout impossible avec ce joueur.' });
      if (m.liste.length >= MAX_AMIS || lui.liste.length >= MAX_AMIS) return G.rep(200, { ok: false, message: 'Liste d\'amis pleine.' });
      if (!m.liste.includes(lien.uid)) m.liste.push(lien.uid);
      if (!lui.liste.includes(moi)) { lui.liste.push(moi); await ecrire(lien.uid, lui); }
      await ecrire(moi, m);
      const amis = await fiche(m);
      return G.rep(200, { ok: true, ajoute: (amis.find((x) => x.uid === lien.uid) || {}).prenom || lui.prenom || 'Joueur', amis });
    }
    if (corps.action === 'retirer') {
      const uid = String(corps.uid || '');
      m.liste = m.liste.filter((x) => x !== uid); m.envoyees = m.envoyees.filter((x) => x !== uid); await ecrire(moi, m);
      if (uid && /^[A-Za-z0-9_-]{1,128}$/.test(uid)) { const lui = await lire(uid); if (lui.liste.includes(moi)) { lui.liste = lui.liste.filter((x) => x !== moi); await ecrire(uid, lui); } }
      return G.rep(200, { ok: true, amis: await fiche(m) });
    }
    if (corps.action === 'jeton') {
      const j = String(corps.jeton || '');
      if (!/^[A-Za-z0-9_:\-]{20,4096}$/.test(j)) return G.rep(400, { ok: false });
      m.jetons = m.jetons.filter((x) => x !== j).concat([j]).slice(-MAX_JETONS); await ecrire(moi, m);
      return G.rep(200, { ok: true });
    }
    if (corps.action === 'annuaire') {
      let tous = []; try { tous = await G.listerDocs(acces, 'pseudos'); } catch (e) { return G.rep(200, { ok: false, message: 'Liste indisponible.' }); }
      const terme = G.clePseudo(String(corps.cherche || '').slice(0, 20));
      const caches = new Set(m.bloques.map((x) => x.uid).concat(m.bloquePar));
      const lignes = tous.filter((d) => d && d.uid && d.uid !== moi && !caches.has(d.uid) && typeof d.pseudo === 'string' && d.cache !== true && (!terme || String(d.id || '').includes(terme)))
        .map((d) => ({ pseudo: propre(d.pseudo, 14), etat: m.liste.includes(d.uid) ? 'ami' : m.demandes.some((x) => x.de === d.uid) ? 'recue' : m.envoyees.includes(d.uid) ? 'envoyee' : '' }))
        .sort((a, b) => a.pseudo.localeCompare(b.pseudo, 'fr', { sensitivity: 'base' }));
      return G.rep(200, { ok: true, total: lignes.length, joueurs: lignes.slice(0, MAX_ANNUAIRE) });
    }
    if (corps.action === 'demander') {
      const cle = G.clePseudo(String(corps.pseudo || '').slice(0, 40));
      const p = cle.length >= 3 ? await G.lireDoc(acces, 'pseudos', cle) : null;
      if (!p || !p.uid) return G.rep(200, { ok: false, message: 'Aucun joueur avec ce pseudo.' });
      if (p.uid === moi) return G.rep(200, { ok: false, message: 'C\'est vous !' });
      return demander(p.uid);
    }
    if (corps.action === 'repondre') {
      const uid = String(corps.uid || '');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || !m.demandes.some((x) => x.de === uid)) return G.rep(200, { ok: false, message: 'Demande introuvable.' });
      const brut = await G.lireDoc(acces, 'amis', uid);
      if (!brut) { m.demandes = m.demandes.filter((x) => x.de !== uid); await ecrire(moi, m); return G.rep(200, { ok: false, message: 'Ce joueur a supprimé son compte.', amis: await fiche(m), demandes: m.demandes }); }
      const lui = normal(brut);
      if (corps.accepter === true) {
        if (m.liste.length >= MAX_AMIS || lui.liste.length >= MAX_AMIS) return G.rep(200, { ok: false, message: 'Liste d\'amis pleine.' });
        await devenirAmis(uid, lui);
      } else {
        m.demandes = m.demandes.filter((x) => x.de !== uid); await ecrire(moi, m);
        if (lui.envoyees.includes(moi)) { lui.envoyees = lui.envoyees.filter((x) => x !== moi); await ecrire(uid, lui); }
      }
      return G.rep(200, { ok: true, amis: await fiche(m), demandes: m.demandes });
    }
    if (corps.action === 'visible') {
      if (!m.pseudo) return G.rep(200, { ok: false, message: 'Choisissez d\'abord un pseudo.' });
      const cle = G.clePseudo(m.pseudo), pd = await G.lireDoc(acces, 'pseudos', cle);
      if (!pd || pd.uid !== moi) return G.rep(200, { ok: false });
      await G.ecrireDoc(acces, 'pseudos', cle, { uid: moi, pseudo: m.pseudo, cache: corps.visible !== true });
      return G.rep(200, { ok: true, visible: corps.visible === true });
    }
    if (corps.action === 'bloquer') {
      let uid = String(corps.uid || '');
      if (!uid && corps.pseudo) { const cle = G.clePseudo(String(corps.pseudo).slice(0, 40)); const p = cle.length >= 3 ? await G.lireDoc(acces, 'pseudos', cle) : null; uid = p && p.uid ? p.uid : ''; }
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid) || uid === moi) return G.rep(200, { ok: false, message: 'Joueur introuvable.' });
      const lui = await lire(uid);
      const nom = lui.pseudo || lui.prenom || (m.demandes.find((x) => x.de === uid) || {}).nom || 'Joueur';
      m.bloques = m.bloques.filter((x) => x.uid !== uid).concat([{ uid, nom: propre(nom, 14) }]).slice(-200);
      m.liste = m.liste.filter((x) => x !== uid); m.envoyees = m.envoyees.filter((x) => x !== uid);
      m.demandes = m.demandes.filter((x) => x.de !== uid); m.invitations = m.invitations.filter((x) => x.de !== uid);
      lui.liste = lui.liste.filter((x) => x !== moi); lui.envoyees = lui.envoyees.filter((x) => x !== moi);
      lui.demandes = lui.demandes.filter((x) => x.de !== moi); lui.invitations = lui.invitations.filter((x) => x.de !== moi);
      if (!lui.bloquePar.includes(moi)) lui.bloquePar.push(moi);
      await ecrire(uid, lui); await ecrire(moi, m);
      return G.rep(200, { ok: true, nom: propre(nom, 14), amis: await fiche(m), demandes: m.demandes, bloques: m.bloques });
    }
    if (corps.action === 'debloquer') {
      const uid = String(corps.uid || '');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return G.rep(400, { ok: false });
      m.bloques = m.bloques.filter((x) => x.uid !== uid); await ecrire(moi, m);
      const lui = await lire(uid); if (lui.bloquePar.includes(moi)) { lui.bloquePar = lui.bloquePar.filter((x) => x !== moi); await ecrire(uid, lui); }
      return G.rep(200, { ok: true, bloques: m.bloques });
    }
    if (corps.action === 'vu') { m.invitations = []; await ecrire(moi, m); return G.rep(200, { ok: true }); }
    if (corps.action === 'inviter') {
      const uid = String(corps.uid || ''), table = String(corps.table || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12), ouverte = corps.ouverte === true, place = [1, 2, 3].includes(+corps.place) ? +corps.place : 0;
      if (!m.liste.includes(uid)) return G.rep(200, { ok: false, message: 'Ce joueur n\'est pas dans vos amis.' });
      if (!table || (ouverte && !/^\d{1,2}$/.test(table))) return G.rep(400, { ok: false });
      if (m.envois.length >= MAX_ENVOIS_HEURE) return G.rep(200, { ok: false, message: 'Trop d\'invitations envoyées : réessayez dans une heure.' });
      const lui = await lire(uid);
      if (!lui.liste.includes(moi)) return G.rep(200, { ok: false, message: 'Ce joueur n\'est pas dans vos amis.' });
      const qui = m.pseudo || m.prenom || 'Un ami';
      lui.invitations = lui.invitations.filter((x) => x.de !== moi).concat([{ de: moi, prenom: qui, table, ouverte, place, le: Date.now() }]).slice(-MAX_INVIT);
      const lien = 'https://belote-verveine.netlify.app/?' + (ouverte ? 'ouverte=' : 'table=') + table + (place ? '&place=' + place : '');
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
