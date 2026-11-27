/* Confirmation d'un achat Google Play — fonction Netlify, sans base de données ni dépendance.
   Le jeu envoie { sku, jeton } ; on vérifie le jeton auprès de Google, puis on confirme l'achat.
   Sans cette confirmation sous 3 jours, Google rembourse l'acheteur.
     · « coach » est l'ABONNEMENT (Coach + IA Expert) : on renvoie aussi sa date d'échéance ;
     · les autres identifiants sont les articles de la boutique, achetés une fois pour toutes.
   Réponses : { ok:true, expire } · { ok:false, definitif:true } (à ne pas retenter) · 502 (à retenter).

   Variables d'environnement à définir dans Netlify (Site configuration → Environment variables) :
     ANDROID_PACKAGE   identifiant de l'appli, ex. app.netlify.belote_verveine.twa
     GOOGLE_SA_EMAIL   adresse du compte de service (…@….iam.gserviceaccount.com)
     GOOGLE_SA_KEY     clé privée du compte de service (bloc -----BEGIN PRIVATE KEY-----)
   Le compte de service doit être invité dans la Play Console avec le droit
   « Gérer les commandes et les abonnements ». */
const crypto = require('crypto');

const SKU_ABONNEMENT = 'coach';
const COULEURS = ['tapis_bordeaux', 'tapis_nuit', 'tapis_ardoise', 'tapis_anis', 'tapis_pastis', 'tapis_indigo', 'tapis_photo',
  'dos_bordeaux', 'dos_nuit', 'dos_noir', 'dos_azur', 'face_blanc', 'face_parchemin'];
const THEMES = ['grimoire', 'neon', 'casino', 'japon', 'pirate', 'medieval', 'maquis', 'bistrot', 'noel', 'halloween'];
// même liste que CATALOGUE dans le jeu : couleurs unies + pour chaque thème le pack et ses trois pièces
const ARTICLES = COULEURS.concat(...THEMES.map((t) => ['pack_' + t, 'tapis_' + t, 'dos_' + t, 'face_' + t]));
const b64u = (x) => Buffer.from(x).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const rep = (code, corps) => ({ statusCode: code, headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }, body: JSON.stringify(corps) });

async function jetonGoogle() {
  const email = process.env.GOOGLE_SA_EMAIL;
  const cle = (process.env.GOOGLE_SA_KEY || '').replace(/\\n/g, '\n');
  if (!email || !cle) throw new Error('configuration');
  const t = Math.floor(Date.now() / 1000);
  const entete = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const charge = b64u(JSON.stringify({ iss: email, scope: 'https://www.googleapis.com/auth/androidpublisher', aud: 'https://oauth2.googleapis.com/token', iat: t, exp: t + 600 }));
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

const INCONNU = (s) => s === 400 || s === 404 || s === 410;   // jeton que Google ne connaît pas (ou plus)

async function abonnement(racine, sku, jeton, entetes) {
  const r = await fetch(racine + '/purchases/subscriptionsv2/tokens/' + encodeURIComponent(jeton), { headers: entetes });
  if (INCONNU(r.status)) return rep(200, { ok: false, definitif: true });
  if (!r.ok) return rep(502, { ok: false });
  const a = await r.json();
  const ligne = (a.lineItems || []).find((l) => l && l.productId === sku);
  if (!ligne) return rep(200, { ok: false, definitif: true });                       // jeton d'un autre produit
  const expire = Date.parse(ligne.expiryTime || '') || 0;
  const etat = a.subscriptionState;
  if (etat === 'SUBSCRIPTION_STATE_PENDING') return rep(200, { ok: false });         // paiement en cours : à retenter
  const actif = etat === 'SUBSCRIPTION_STATE_ACTIVE' || etat === 'SUBSCRIPTION_STATE_IN_GRACE_PERIOD' ||
    (etat === 'SUBSCRIPTION_STATE_CANCELED' && expire > Date.now());                 // résilié : valable jusqu'à l'échéance payée
  if (!actif) return rep(200, { ok: false, definitif: true });                       // expiré, suspendu, en pause…
  if (a.acknowledgementState !== 'ACKNOWLEDGEMENT_STATE_ACKNOWLEDGED') {
    const c = await fetch(racine + '/purchases/subscriptions/' + encodeURIComponent(sku) + '/tokens/' + encodeURIComponent(jeton) + ':acknowledge',
      { method: 'POST', headers: { ...entetes, 'Content-Type': 'application/json' }, body: '{}' });
    if (!c.ok) return rep(502, { ok: false });
  }
  return rep(200, { ok: true, expire });
}

async function article(racine, sku, jeton, entetes) {
  const base = racine + '/purchases/products/' + encodeURIComponent(sku) + '/tokens/' + encodeURIComponent(jeton);
  const r = await fetch(base, { headers: entetes });
  if (INCONNU(r.status)) return rep(200, { ok: false, definitif: true });
  if (!r.ok) return rep(502, { ok: false });
  const achat = await r.json();
  if (achat.purchaseState !== 0) return rep(200, { ok: false, definitif: achat.purchaseState === 1 });   // 1 = annulé, 2 = en attente
  if (achat.acknowledgementState !== 1) {
    const c = await fetch(base + ':acknowledge', { method: 'POST', headers: { ...entetes, 'Content-Type': 'application/json' }, body: '{}' });
    if (!c.ok) return rep(502, { ok: false });
  }
  return rep(200, { ok: true, expire: 0 });
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return rep(405, { ok: false });
  let sku, jeton;
  try { ({ sku, jeton } = JSON.parse(event.body || '{}')); } catch (e) { return rep(400, { ok: false, definitif: true }); }
  if ((sku !== SKU_ABONNEMENT && !ARTICLES.includes(sku)) || typeof jeton !== 'string' || jeton.length < 20 || jeton.length > 2000 || /[^A-Za-z0-9._\-]/.test(jeton)) {
    return rep(400, { ok: false, definitif: true });
  }
  const paquet = process.env.ANDROID_PACKAGE;
  if (!paquet) return rep(500, { ok: false });
  try {
    const entetes = { Authorization: 'Bearer ' + await jetonGoogle() };
    const racine = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(paquet);
    return await (sku === SKU_ABONNEMENT ? abonnement : article)(racine, sku, jeton, entetes);
  } catch (e) {
    return rep(502, { ok: false });
  }
};
exports.ARTICLES = ARTICLES;
