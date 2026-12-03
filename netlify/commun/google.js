/* Outils communs aux fonctions serveur — sans aucune dépendance.
   · jeton d'accès d'un compte de service Google (JWT signé RS256) ;
   · vérification d'un jeton de connexion Firebase (le joueur prouve qui il est) ;
   · lecture / écriture / suppression d'un document Firestore par l'API REST. */
const crypto = require('crypto');

const PROJET = process.env.FIREBASE_PROJECT || 'belote-contree-96a5a';
const b64u = (x) => Buffer.from(x).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const deb64u = (s) => Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
const rep = (code, corps) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(corps) });

async function jetonService(email, cleBrute, portee) {
  const cle = (cleBrute || '').replace(/\\n/g, '\n');
  if (!email || !cle) throw new Error('configuration');
  const t = Math.floor(Date.now() / 1000);
  const entete = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const charge = b64u(JSON.stringify({ iss: email, scope: portee, aud: 'https://oauth2.googleapis.com/token', iat: t, exp: t + 600 }));
  const signature = crypto.createSign('RSA-SHA256').update(entete + '.' + charge).sign(cle);
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + entete + '.' + charge + '.' + b64u(signature),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error('authentification');
  return j.access_token;
}
const firebaseConfigure = () => !!(process.env.FIREBASE_SA_EMAIL && process.env.FIREBASE_SA_KEY);
const jetonFirebase = () => jetonService(process.env.FIREBASE_SA_EMAIL, process.env.FIREBASE_SA_KEY, 'https://www.googleapis.com/auth/datastore https://www.googleapis.com/auth/identitytoolkit');

/* ---- jeton de connexion Firebase : signature, émetteur, destinataire, dates ---- */
let certificats = null, certificatsFin = 0;
async function clesFirebase() {
  if (certificats && Date.now() < certificatsFin) return certificats;
  const r = await fetch('https://www.googleapis.com/robot/v1/metadata/x509/securetoken@system.gserviceaccount.com');
  if (!r.ok) throw new Error('certificats');
  certificats = await r.json();
  const m = /max-age=(\d+)/.exec((r.headers && r.headers.get && r.headers.get('cache-control')) || '');
  certificatsFin = Date.now() + Math.min(m ? +m[1] : 3600, 21600) * 1000;
  return certificats;
}
// renvoie { uid, email, nom } ou null si le jeton n'est pas valable
async function verifierJoueur(idToken) {
  if (typeof idToken !== 'string' || idToken.length < 100 || idToken.length > 4096) return null;
  const p = idToken.split('.');
  if (p.length !== 3) return null;
  let entete, charge;
  try { entete = JSON.parse(deb64u(p[0]).toString()); charge = JSON.parse(deb64u(p[1]).toString()); } catch (e) { return null; }
  if (entete.alg !== 'RS256' || !entete.kid) return null;
  const cert = (await clesFirebase())[entete.kid];
  if (!cert) return null;
  let valable = false;
  try { valable = crypto.createVerify('RSA-SHA256').update(p[0] + '.' + p[1]).verify(cert, deb64u(p[2])); } catch (e) { valable = false; }
  if (!valable) return null;
  const t = Math.floor(Date.now() / 1000);
  if (charge.aud !== PROJET || charge.iss !== 'https://securetoken.google.com/' + PROJET) return null;
  if (!(charge.exp > t) || !(charge.iat <= t + 300) || !(charge.auth_time <= t + 300)) return null;
  if (typeof charge.sub !== 'string' || !charge.sub || charge.sub.length > 128 || /[^A-Za-z0-9_-]/.test(charge.sub)) return null;
  return { uid: charge.sub, email: typeof charge.email === 'string' ? charge.email : '', emailVerifie: charge.email_verified === true, nom: typeof charge.name === 'string' ? charge.name : '' };
}

/* ---- Firestore (REST) ---- */
const enc = (v) => {
  if (v === null || v === undefined) return { nullValue: null };
  if (typeof v === 'boolean') return { booleanValue: v };
  if (typeof v === 'number') return Number.isInteger(v) ? { integerValue: String(v) } : { doubleValue: v };
  if (typeof v === 'string') return { stringValue: v };
  if (Array.isArray(v)) return { arrayValue: { values: v.map(enc) } };
  const fields = {}; for (const k of Object.keys(v)) fields[k] = enc(v[k]);
  return { mapValue: { fields } };
};
const dec = (v) => {
  if (!v || typeof v !== 'object') return null;
  if ('booleanValue' in v) return !!v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return Number(v.doubleValue);
  if ('stringValue' in v) return String(v.stringValue);
  if ('arrayValue' in v) return ((v.arrayValue && v.arrayValue.values) || []).map(dec);
  if ('mapValue' in v) { const o = {}; const f = (v.mapValue && v.mapValue.fields) || {}; for (const k of Object.keys(f)) o[k] = dec(f[k]); return o; }
  return null;
};
const cheminDoc = (col, id) => 'https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/databases/(default)/documents/' + col + '/' + encodeURIComponent(id);
async function lireDoc(acces, col, id) {
  const r = await fetch(cheminDoc(col, id), { headers: { Authorization: 'Bearer ' + acces } });
  if (r.status === 404) return null;
  if (!r.ok) throw new Error('lecture');
  const j = await r.json();
  return dec({ mapValue: { fields: j.fields || {} } });
}
async function ecrireDoc(acces, col, id, donnees) {
  const r = await fetch(cheminDoc(col, id), { method: 'PATCH', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: enc(donnees).mapValue.fields }) });
  if (!r.ok) throw new Error('ecriture');
}
async function supprimerDoc(acces, col, id) {
  const r = await fetch(cheminDoc(col, id), { method: 'DELETE', headers: { Authorization: 'Bearer ' + acces } });
  if (!r.ok && r.status !== 404) throw new Error('suppression');
}
async function supprimerUtilisateur(acces, uid) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/accounts:delete', { method: 'POST', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: uid }) });
  if (!r.ok) throw new Error('utilisateur');
}
// date du jour à Paris (AAAA-MM-JJ), comme celle de la donne du jour dans le jeu
function jourParis(decalage) { const d = new Date(Date.now() + (decalage || 0) * 86400000); return new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Paris', year: 'numeric', month: '2-digit', day: '2-digit' }).format(d); }
// tous les documents d'une collection : [{ id, ...champs }]
async function listerDocs(acces, col) {
  const out = []; let page = '';
  for (let i = 0; i < 50; i++) {
    const r = await fetch('https://firestore.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/databases/(default)/documents/' + col + '?pageSize=300' + (page ? '&pageToken=' + encodeURIComponent(page) : ''), { headers: { Authorization: 'Bearer ' + acces } });
    if (!r.ok) throw new Error('liste');
    const j = await r.json();
    for (const d of j.documents || []) out.push(Object.assign({ id: decodeURIComponent(String(d.name || '').split('/').pop()) }, dec({ mapValue: { fields: d.fields || {} } })));
    if (!j.nextPageToken) break; page = j.nextPageToken;
  }
  return out;
}
// création seulement si le document n'existe pas encore (réservation d'un pseudo) : false s'il existe déjà
async function creerDoc(acces, col, id, donnees) {
  const r = await fetch(cheminDoc(col, id) + '?currentDocument.exists=false', { method: 'PATCH', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' }, body: JSON.stringify({ fields: enc(donnees).mapValue.fields }) });
  if (r.ok) return true;
  if (r.status === 400 || r.status === 409 || r.status === 412) return false;
  throw new Error('creation');
}
// pseudo des parties en ligne : unique sans tenir compte des majuscules, des accents ni des séparateurs
const PSEUDOS_RESERVES = ['admin', 'administrateur', 'editeur', 'moderateur', 'support', 'belote', 'belotecontree', 'joueur', 'invite', 'ordinateur', 'ia', 'nord', 'sud', 'est', 'ouest', 'arverveine'];
// mots refusés dans un pseudo (comparés sans accents, majuscules ni séparateurs, chiffres lus comme des lettres)
const MOTS_INTERDITS = ['connard', 'connasse', 'conasse', 'salope', 'salaud', 'pute', 'putain', 'enculer', 'encule', 'nique', 'niquer', 'batard', 'batarde', 'merde', 'couille', 'bite', 'zizi', 'chatte', 'teub', 'pd', 'pede', 'tapette', 'gouine', 'negre', 'negro', 'bougnoule', 'youpin', 'raton', 'nazi', 'hitler', 'fdp', 'ntm', 'tg', 'ftg', 'abruti', 'debile', 'cretin', 'mongol', 'gogol', 'fuck', 'shit', 'bitch', 'dick', 'cock', 'pussy', 'nigger', 'nigga', 'whore', 'slut', 'cunt', 'asshole', 'porn', 'porno', 'sexe', 'sex', 'xxx', 'viol', 'violeur', 'pedo', 'pedophile', 'cul', 'nichon', 'branleur', 'branle', 'suce', 'sucer', 'pipe', 'cocu', 'catin', 'trainee', 'grognasse', 'pouffiasse', 'tafiole', 'fiotte', 'lopette', 'nazie', 'terroriste', 'daech', 'isis'];
const COURTS = ['pd', 'tg', 'cul', 'fdp', 'ntm', 'ftg', 'xxx', 'sex', 'pipe', 'suce', 'bite', 'viol', 'pute', 'nique', 'raton', 'pede', 'pedo', 'dick', 'cock', 'shit', 'sexe', 'zizi', 'teub', 'cocu', 'isis'];
function pseudoGrossier(p) {
  const base = String(p || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  const lettres = base.replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/\$/g, 's').replace(/@/g, 'a');
  const colle = lettres.replace(/[^a-z]/g, ''), mots = lettres.split(/[^a-z]+/).filter(Boolean);
  return MOTS_INTERDITS.some((m) => COURTS.includes(m) ? mots.includes(m) : colle.includes(m));
}
function clePseudo(p) { return String(p || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]/g, ''); }
function pseudoValide(p) {
  const v = String(p || '').replace(/\s+/g, ' ').trim();
  if (v.length < 3 || v.length > 14) return { ok: false, message: 'Le pseudo doit compter de 3 à 14 caractères.' };
  if (!/^[\p{L}\p{N}][\p{L}\p{N} ._-]*$/u.test(v)) return { ok: false, message: 'Lettres, chiffres, espace, point, tiret et souligné seulement.' };
  const c = clePseudo(v);
  if (c.length < 3) return { ok: false, message: 'Le pseudo doit compter au moins 3 lettres ou chiffres.' };
  if (PSEUDOS_RESERVES.includes(c)) return { ok: false, message: 'Ce pseudo est réservé.' };
  if (pseudoGrossier(v)) return { ok: false, message: 'Ce pseudo n\'est pas accepté : choisissez-en un autre.' };
  return { ok: true, pseudo: v, cle: c };
}
// nom et adresse de quelques comptes, d'après leur identifiant : { uid: { nom, email } }
async function infosUtilisateurs(acces, uids) {
  const out = {}; const liste = uids.filter((u) => typeof u === 'string' && u);
  for (let i = 0; i < liste.length; i += 100) {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/accounts:lookup', { method: 'POST', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' }, body: JSON.stringify({ localId: liste.slice(i, i + 100) }) });
    if (!r.ok) continue;
    const j = await r.json();
    for (const u of j.users || []) out[u.localId] = { nom: u.displayName || ((u.providerUserInfo || []).find((p) => p && p.displayName) || {}).displayName || '', email: u.email || ((u.providerUserInfo || []).find((p) => p && p.email) || {}).email || '' };
  }
  return out;
}
// tous les comptes joueurs (adresse, dates de création et de dernière connexion)
async function listerUtilisateurs(acces) {
  const out = []; let page = '';
  for (let i = 0; i < 50; i++) {
    const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/accounts:batchGet?maxResults=500' + (page ? '&nextPageToken=' + encodeURIComponent(page) : ''), { headers: { Authorization: 'Bearer ' + acces } });
    if (!r.ok) throw new Error('comptes');
    const j = await r.json();
    for (const u of j.users || []) out.push({ uid: u.localId, email: u.email || ((u.providerUserInfo || []).find((p) => p && p.email) || {}).email || '', nom: u.displayName || '', cree: Number(u.createdAt) || 0, vu: Number(u.lastLoginAt) || Number(u.lastRefreshAt && Date.parse(u.lastRefreshAt)) || 0 });
    if (!j.nextPageToken) break; page = j.nextPageToken;
  }
  return out;
}
// compte joueur correspondant à une adresse e-mail (null s'il n'existe pas encore)
async function trouverUtilisateur(acces, email) {
  const r = await fetch('https://identitytoolkit.googleapis.com/v1/projects/' + encodeURIComponent(PROJET) + '/accounts:lookup', { method: 'POST', headers: { Authorization: 'Bearer ' + acces, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: [email] }) });
  if (!r.ok) throw new Error('recherche');
  const j = await r.json();
  let u = (j.users || []).filter((x) => x && x.localId);
  if (!u.length) {   // adresse enregistrée avec des majuscules, ou seulement connue par le fournisseur (Google) : on parcourt les comptes
    const cible = String(email).toLowerCase();
    u = (await listerUtilisateurs(acces)).filter((x) => String(x.email || '').toLowerCase() === cible).map((x) => ({ localId: x.uid, emailVerified: true }));
  }
  if (!u.length) return null;
  u.sort((a, b) => (b.emailVerified === true) - (a.emailVerified === true));
  return { uid: u[0].localId, verifie: u[0].emailVerified === true };
}
// droits d'un joueur, toujours sous la même forme
const droitsVides = () => ({ famille: false, offertExpire: 0, coachExpire: 0, stripeExpire: 0, stripeAbo: '', stripeClient: '', articles: [], codes: {}, ligne: 0, ligneCle: '', normales: [], normalesCles: [] });
function normaliserDroits(d) {
  const v = droitsVides(); if (!d || typeof d !== 'object') return v;
  v.famille = d.famille === true;
  v.offertExpire = Number(d.offertExpire) > 0 ? Number(d.offertExpire) : 0;
  v.coachExpire = Number(d.coachExpire) > 0 ? Number(d.coachExpire) : 0;
  v.stripeExpire = Number(d.stripeExpire) > 0 ? Number(d.stripeExpire) : 0;          // abonnement payé sur le site (Stripe)
  v.stripeAbo = typeof d.stripeAbo === 'string' && /^sub_[A-Za-z0-9]{1,80}$/.test(d.stripeAbo) ? d.stripeAbo : '';
  v.stripeClient = typeof d.stripeClient === 'string' && /^cus_[A-Za-z0-9]{1,80}$/.test(d.stripeClient) ? d.stripeClient : '';
  v.ligne = Math.max(0, Math.min(1000, parseInt(d.ligne, 10) || 0));             // parties en ligne d'essai déjà jouées
  v.ligneCle = typeof d.ligneCle === 'string' ? d.ligneCle.slice(0, 48) : '';
  // niveau Normal sans abonnement : parties des dernières heures (heure, clé de la partie), 10 au plus
  if (Array.isArray(d.normales)) { const cl = Array.isArray(d.normalesCles) ? d.normalesCles : []; d.normales.forEach((t, i) => { if (Number(t) > 0) { v.normales.push(Number(t)); v.normalesCles.push(String(cl[i] || '').slice(0, 48)); } }); v.normales = v.normales.slice(-10); v.normalesCles = v.normalesCles.slice(-10); }
  v.creditsImage = Math.max(0, Math.min(100, parseInt(d.creditsImage, 10) || 0));   // tapis personnalisé : images payées pas encore posées (v149)
  v.articles = Array.isArray(d.articles) ? d.articles.filter((x) => typeof x === 'string').slice(0, 200) : [];
  if (d.codes && typeof d.codes === 'object') for (const k of Object.keys(d.codes)) v.codes[k] = Number(d.codes[k]) || 0;
  return v;
}

module.exports = { jourParis, PROJET, rep, jetonService, firebaseConfigure, jetonFirebase, verifierJoueur, lireDoc, ecrireDoc, supprimerDoc, supprimerUtilisateur, trouverUtilisateur, infosUtilisateurs, creerDoc, clePseudo, pseudoValide, pseudoGrossier, listerDocs, listerUtilisateurs, normaliserDroits, enc, dec };
