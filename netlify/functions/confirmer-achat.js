/* Confirmation d'un achat Google Play — fonction Netlify, sans base de données ni dépendance.
   Le jeu envoie { sku, jeton } ; on vérifie le jeton auprès de Google, puis on confirme l'achat.
   Sans cette confirmation sous 3 jours, Google rembourse l'acheteur.
     · « coach » est l'ABONNEMENT (Coach + IA Expert) : on renvoie aussi sa date d'échéance ;
     · les autres identifiants sont les articles de la boutique, achetés une fois pour toutes.
   Si le joueur est connecté à son compte (champ « compte » : son jeton de connexion), l'achat confirmé est aussi
   inscrit dans ses droits, pour qu'il le retrouve sur ses autres appareils.
   Réponses : { ok:true, expire } · { ok:false, definitif:true } (à ne pas retenter) · 502 (à retenter).

   Variables d'environnement à définir dans Netlify (Site configuration → Environment variables) :
     ANDROID_PACKAGE   identifiant de l'appli, ex. app.netlify.belote_verveine.twa
     GOOGLE_SA_EMAIL   adresse du compte de service (…@….iam.gserviceaccount.com)
     GOOGLE_SA_KEY     clé privée du compte de service (bloc -----BEGIN PRIVATE KEY-----)
   Le compte de service doit être invité dans la Play Console avec le droit
   « Gérer les commandes et les abonnements ». */
const G = require('../commun/google.js');
const rep = G.rep;

const SKU_ABONNEMENT = 'coach';
const SKUS_ABONNEMENT = ['coach', 'coach_an'];        // 3 mois, 1 an (v146)
const estAbo = (sku) => SKUS_ABONNEMENT.includes(sku);
// achat consommable (v149) : une image de tapis personnalisé, 3 €, rachetable à chaque nouvelle image (abonnés)
const CONSOMMABLES = ['tapis_image'];
const estConso = (sku) => CONSOMMABLES.includes(sku);
const COULEURS = ['tapis_bordeaux', 'tapis_nuit', 'tapis_ardoise', 'tapis_anis', 'tapis_pastis', 'tapis_indigo', 'tapis_photo',
  'dos_bordeaux', 'dos_nuit', 'dos_noir', 'dos_azur', 'face_blanc', 'face_parchemin'];
const THEMES = ['grimoire', 'neon', 'casino', 'japon', 'pirate', 'medieval', 'maquis', 'bistrot', 'noel', 'halloween'];
// même liste que CATALOGUE dans le jeu : couleurs unies + pour chaque thème le pack et ses trois pièces
// + les systèmes d'annonces personnels supplémentaires des abonnés (1,99 € chacun)
// + sans abonnement (v123) : un système d'annonces du jeu acheté pour toujours, et un système personnel (4,99 € chacun)
const SYSTEMES_JEU = ['maison', 'das', 'petitjeu', 'grdg'];
const ARTICLES = COULEURS.concat(...THEMES.map((t) => ['pack_' + t, 'tapis_' + t, 'dos_' + t, 'face_' + t]), [1, 2, 3, 4, 5].map((i) => 'systeme_' + i),
  SYSTEMES_JEU.map((s) => 'sysachat_' + s), [1, 2, 3, 4, 5].map((i) => 'syslibre_' + i));
// prix TTC en centimes d'euro, le même sur le site (Stripe) et dans Google Play
const prixCentimes = (sku) => (sku === 'tapis_image' ? 300 : sku === 'coach_an' ? 1999 : sku === 'coach' ? 599 : /^(pack_|sysachat_|syslibre_)/.test(sku) ? 499 : 199);
// compte de service pour Google Play : celui indiqué par GOOGLE_SA_*, sinon celui de Firebase (le même compte peut servir aux deux)
const jetonGoogle = () => G.jetonService(process.env.GOOGLE_SA_EMAIL || process.env.FIREBASE_SA_EMAIL, process.env.GOOGLE_SA_KEY || process.env.FIREBASE_SA_KEY, 'https://www.googleapis.com/auth/androidpublisher');
const paquetAndroid = () => process.env.ANDROID_PACKAGE || 'app.netlify.belote_verveine.twa';

// l'achat vient d'être confirmé par Google : on l'inscrit sur le compte du joueur (jamais bloquant pour l'achat lui-même)
async function inscrire(compte, sku, expire, jeton) {
  try {
    if (!compte || !G.firebaseConfigure()) return;
    const joueur = await G.verifierJoueur(compte);
    if (!joueur) return;
    const acces = await G.jetonFirebase();
    // un achat appartient au premier compte auquel il a été rattaché : se connecter tour à tour
    // sur le même téléphone ne le distribue pas à plusieurs comptes
    const cle = require('crypto').createHash('sha256').update(String(jeton)).digest('hex');
    const lien = await G.lireDoc(acces, 'achats', cle);
    if (lien && lien.uid && lien.uid !== joueur.uid) return;
    if (estConso(sku) && lien) return true;                       // déjà compté : un jeton ne crédite qu'une fois
    if (!lien) await G.ecrireDoc(acces, 'achats', cle, { uid: joueur.uid, sku: sku, le: Date.now() });
    const d = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
    if (estConso(sku)) d.creditsImage += 1;
    else if (estAbo(sku)) d.coachExpire = Math.max(d.coachExpire, expire || 0);
    else if (d.articles.indexOf(sku) < 0) d.articles.push(sku);
    await G.ecrireDoc(acces, 'droits', joueur.uid, d);
    return true;
  } catch (e) { /* le compte sera mis à jour au prochain lancement */ return false; }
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
  let sku, jeton, compte;
  try { ({ sku, jeton, compte } = JSON.parse(event.body || '{}')); } catch (e) { return rep(400, { ok: false, definitif: true }); }
  if ((!estAbo(sku) && !ARTICLES.includes(sku) && !estConso(sku)) || typeof jeton !== 'string' || jeton.length < 20 || jeton.length > 2000 || /[^A-Za-z0-9._\-]/.test(jeton)) {
    return rep(400, { ok: false, definitif: true });
  }
  const paquet = paquetAndroid();
  try {
    const entetes = { Authorization: 'Bearer ' + await jetonGoogle() };
    const racine = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/' + encodeURIComponent(paquet);
    const r = await (estAbo(sku) ? abonnement : article)(racine, sku, jeton, entetes);
    if (r.statusCode === 200) { const c = JSON.parse(r.body); if (c.ok) {
      const inscrit = await inscrire(compte, sku, c.expire, jeton);
      // consommable : une fois crédité sur le compte, Google le « consomme » pour qu'il puisse être racheté
      if (estConso(sku)) {
        if (!inscrit) return rep(200, { ok: false, message: 'Connectez-vous à votre compte pour recevoir cet achat.' });
        await fetch(racine + '/purchases/products/' + encodeURIComponent(sku) + '/tokens/' + encodeURIComponent(jeton) + ':consume', { method: 'POST', headers: { ...entetes, 'Content-Type': 'application/json' }, body: '{}' }).catch(() => {});
      }
    } }
    return r;
  } catch (e) {
    return rep(502, { ok: false });
  }
};
exports.ARTICLES = ARTICLES;
exports.estAbo = estAbo;
exports.estConso = estConso;
exports.prixCentimes = prixCentimes;
exports.jetonGoogle = jetonGoogle;
exports.paquetAndroid = paquetAndroid;
