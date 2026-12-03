/* Paiement sur le site (hors appli Android) — fonction Netlify, sans dépendance.
   Les achats passent par Stripe Checkout (page de paiement hébergée par Stripe) : aucune donnée de carte
   ne transite par le jeu. Pas de webhook : au retour du paiement, le jeu demande au serveur de vérifier
   la session auprès de Stripe ; l'abonnement est revérifié auprès de Stripe à chaque lancement.

   Actions (POST, avec idToken) :
     session    { sku, renonce }  → { url } de la page de paiement Stripe
     confirmer  { session }       → vérifie un paiement terminé et l'inscrit sur le compte
     abonnement {}                → revérifie l'abonnement en cours (renouvellement, résiliation)
     portail    {}                → { url } de l'espace client Stripe (carte, factures, résiliation)
   Variable : STRIPE_SECRET_KEY (clé secrète, de test « sk_test_… » puis de production « sk_live_… »). */
const G = require('../commun/google.js');
const { ARTICLES, prixCentimes, estAbo, estConso } = require('./confirmer-achat.js');

const SITE = 'https://belote-verveine.netlify.app/';
const SKU_ABONNEMENT = 'coach';
const MARGE = 2 * 86400000;            // deux jours de marge après l'échéance (paiement du renouvellement en cours)
const prix = (sku) => prixCentimes(sku);
// micro-entreprise en franchise en base : mention obligatoire sur les reçus et factures
const MENTION_TVA = 'TVA non applicable, art. 293 B du CGI';
const NOMS = { coach: 'Abonnement Belote Contrée — 3 mois (jeu en ligne, Coach, niveau Expert)', coach_an: 'Abonnement Belote Contrée — 1 an (jeu en ligne, Coach, niveau Expert)', tapis_image: 'Tapis personnalisé — une image (abonnés)' };
const NOMS_SYS = { maison: 'Convention maison', das: '80, 2 As', petitjeu: 'Petit jeu', grdg: 'Groupées / Dégroupées' };
const nomArticle = (sku) => NOMS[sku] || (sku.indexOf('sysachat_') === 0 ? 'Système d\'annonces « ' + (NOMS_SYS[sku.slice(9)] || sku.slice(9)) + ' »' : sku.indexOf('syslibre_') === 0 ? 'Système d\'annonces personnel' : sku.indexOf('systeme_') === 0 ? 'Système d\'annonces supplémentaire' : sku.indexOf('pack_') === 0 ? 'Pack de thème ' + sku.slice(5) : 'Thème ' + sku.replace('_', ' '));

function formulaire(obj, prefixe, out) {
  out = out || [];
  for (const k of Object.keys(obj)) {
    const v = obj[k], cle = prefixe ? prefixe + '[' + k + ']' : k;
    if (v === undefined || v === null) continue;
    if (typeof v === 'object') formulaire(v, cle, out);
    else out.push(encodeURIComponent(cle) + '=' + encodeURIComponent(String(v)));
  }
  return out.join('&');
}
async function stripe(methode, chemin, corps) {
  const r = await fetch('https://api.stripe.com/v1/' + chemin, {
    method: methode,
    headers: { Authorization: 'Bearer ' + process.env.STRIPE_SECRET_KEY, 'Content-Type': 'application/x-www-form-urlencoded', 'Stripe-Version': '2024-06-20' },
    body: corps ? formulaire(corps) : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error((j.error && j.error.message) || ('HTTP ' + r.status)); e.statut = r.status; throw e; }
  return j;
}
// échéance d'un abonnement Stripe (champ déplacé sur les lignes dans les versions récentes de l'API)
function echeance(sub) {
  const fin = Number(sub.current_period_end) || Number(sub.items && sub.items.data && sub.items.data[0] && sub.items.data[0].current_period_end) || 0;
  return fin * 1000;
}
function expireAbo(sub) {
  if (!sub || !['active', 'trialing', 'past_due'].includes(sub.status)) return sub && sub.status === 'canceled' ? Math.min(echeance(sub), (Number(sub.ended_at) || 0) * 1000 || echeance(sub)) : 0;
  return echeance(sub) + MARGE;
}

// identifiant d'une vente : le paiement Stripe (payment_intent), commun au retour du joueur, au webhook et au remboursement
const cleVente = (pi, repli) => String((pi && pi.id) || pi || repli || '');
// inscrit une vente (idempotent : même clé = même document) pour le tableau de bord de l'éditeur
async function noterVente(acces, cle, v) {
  if (!cle) return;
  const ancienne = (await G.lireDoc(acces, 'ventes', cle)) || {};
  await G.ecrireDoc(acces, 'ventes', cle, { uid: v.uid || ancienne.uid || '', sku: v.sku || ancienne.sku || '', montant: Number(v.montant) || Number(ancienne.montant) || 0, le: ancienne.le || v.le || Date.now(), rembourse: Number(ancienne.rembourse) || 0, type: v.type || ancienne.type || '' });
}
// session de paiement terminée (récupérée auprès de Stripe, développée avec subscription et invoice) → droits du joueur + vente
async function appliquerSession(acces, s) {
  const uid = String(s.client_reference_id || '');
  if (!uid || s.status !== 'complete' || !['paid', 'no_payment_required'].includes(s.payment_status)) return null;
  const sku = String((s.metadata && s.metadata.sku) || '');
  const pi = s.payment_intent || (s.invoice && typeof s.invoice === 'object' ? s.invoice.payment_intent : null);
  const cle = cleVente(pi, s.id), deja = await G.lireDoc(acces, 'ventes', cle);
  const rembourse = !!(deja && Number(deja.rembourse) > 0);   // un article remboursé n'est pas rendu par un nouveau retour sur la page
  const d = G.normaliserDroits(await G.lireDoc(acces, 'droits', uid));
  if (typeof s.customer === 'string') d.stripeClient = s.customer;
  else if (s.customer && s.customer.id) d.stripeClient = s.customer.id;
  if (estAbo(sku) && s.subscription && typeof s.subscription === 'object') { d.stripeAbo = s.subscription.id; d.stripeExpire = expireAbo(s.subscription); }
  else if (estConso(sku)) { if (!deja && !rembourse) d.creditsImage += 1; }   // une vente = une image, jamais comptée deux fois
  else if (ARTICLES.includes(sku) && !d.articles.includes(sku) && !rembourse) d.articles.push(sku);
  await G.ecrireDoc(acces, 'droits', uid, d);
  await noterVente(acces, cle, { uid, sku, montant: s.amount_total, le: (Number(s.created) || 0) * 1000 || Date.now(), type: estAbo(sku) ? 'abonnement' : 'article' });
  return { uid, sku, droits: d };
}
const lireSession = (id) => stripe('GET', 'checkout/sessions/' + id + '?expand[]=subscription&expand[]=invoice');

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return G.rep(405, { ok: false });
  let corps; try { corps = JSON.parse(event.body || '{}'); } catch (e) { return G.rep(400, { ok: false }); }
  if (!corps || typeof corps !== 'object') return G.rep(400, { ok: false });
  if (!process.env.STRIPE_SECRET_KEY || !G.firebaseConfigure()) return G.rep(503, { ok: false, message: 'Le paiement sur le site n\'est pas encore ouvert.' });
  try {
    const joueur = await G.verifierJoueur(corps.idToken);
    if (!joueur) return G.rep(401, { ok: false, message: 'Connexion expirée : reconnectez-vous.' });
    const acces = await G.jetonFirebase(), uid = joueur.uid;
    const lireDroits = async () => G.normaliserDroits(await G.lireDoc(acces, 'droits', uid));
    const t = Date.now();

    if (corps.action === 'session') {
      const sku = String(corps.sku || '');
      if (!estAbo(sku) && !ARTICLES.includes(sku) && !estConso(sku)) return G.rep(400, { ok: false });
      if (corps.renonce !== true) return G.rep(200, { ok: false, message: 'Cochez la case pour demander l\'accès immédiat.' });
      const d = await lireDroits();
      if (estAbo(sku) && (d.famille || d.stripeExpire > t || d.coachExpire > t)) return G.rep(200, { ok: false, message: 'Vous avez déjà un abonnement en cours.' });
      if (estConso(sku) && !(d.famille || d.offertExpire > t || d.coachExpire > t || d.stripeExpire > t)) return G.rep(200, { ok: false, message: 'Le tapis personnalisé est réservé aux abonnés.' });
      if (!estAbo(sku) && !estConso(sku) && (d.famille || d.articles.includes(sku))) return G.rep(200, { ok: false, message: 'Vous possédez déjà cet article.' });
      const meta = { uid, sku, renonciation: new Date(t).toISOString() };
      const ligne = { price_data: { currency: 'eur', unit_amount: prix(sku), product_data: { name: nomArticle(sku), description: MENTION_TVA } }, quantity: 1 };
      if (estAbo(sku)) ligne.price_data.recurring = sku === 'coach_an' ? { interval: 'year', interval_count: 1 } : { interval: 'month', interval_count: 3 };
      const s = await stripe('POST', 'checkout/sessions', {
        mode: estAbo(sku) ? 'subscription' : 'payment',
        line_items: { 0: ligne },
        client_reference_id: uid,
        metadata: meta,
        ...(estAbo(sku) ? { subscription_data: { metadata: meta, description: nomArticle(sku) + ' — ' + MENTION_TVA } } : { payment_intent_data: { metadata: meta, description: nomArticle(sku) + ' — ' + MENTION_TVA } }),
        ...(d.stripeClient ? { customer: d.stripeClient } : { customer_email: joueur.email || undefined }),
        ...(!estAbo(sku) && !d.stripeClient ? { customer_creation: 'always' } : {}),
        locale: 'fr',
        success_url: SITE + '?paiement=ok&session={CHECKOUT_SESSION_ID}',
        cancel_url: SITE + '?paiement=annule',
        custom_text: { submit: { message: 'Vous avez demandé l\'accès immédiat au contenu et renoncé à votre droit de rétractation de 14 jours (art. L221-28 du Code de la consommation). Conditions : ' + SITE + 'conditions.html. Prix nets : ' + MENTION_TVA + '.' } },
      });
      return G.rep(200, { ok: true, url: s.url });
    }

    if (corps.action === 'confirmer') {
      const id = String(corps.session || '');
      if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return G.rep(400, { ok: false });
      const s = await lireSession(id);
      if (s.client_reference_id !== uid) return G.rep(403, { ok: false, message: 'Ce paiement appartient à un autre compte.' });
      const fait = await appliquerSession(acces, s);
      if (!fait) return G.rep(200, { ok: false, attente: true, message: 'Paiement non terminé.' });
      return G.rep(200, { ok: true, sku: fait.sku, droits: fait.droits });
    }

    if (corps.action === 'abonnement') {
      const d = await lireDroits();
      if (!d.stripeAbo) return G.rep(200, { ok: true, aucun: true });
      const sub = await stripe('GET', 'subscriptions/' + d.stripeAbo);
      if (!sub.metadata || sub.metadata.uid !== uid) return G.rep(403, { ok: false });
      d.stripeExpire = expireAbo(sub);
      await G.ecrireDoc(acces, 'droits', uid, d);
      return G.rep(200, { ok: true, statut: sub.status, resilie: sub.cancel_at_period_end === true, expire: d.stripeExpire, droits: d });
    }

    if (corps.action === 'portail') {
      const d = await lireDroits();
      if (!d.stripeClient) return G.rep(200, { ok: false, message: 'Aucun achat sur le site pour ce compte.' });
      const p = await stripe('POST', 'billing_portal/sessions', { customer: d.stripeClient, return_url: SITE + '?paiement=portail', locale: 'fr' });
      return G.rep(200, { ok: true, url: p.url });
    }
    return G.rep(400, { ok: false, message: 'Action inconnue.' });
  } catch (e) {
    // l'étape aide l'éditeur à diagnostiquer (clé refusée, droits insuffisants…) sans rien révéler de la clé
    const etape = e.statut === 401 ? 'cle-refusee' : e.statut === 403 ? 'cle-sans-droits' : e.statut ? 'stripe-' + e.statut : 'reseau';
    return G.rep(502, { ok: false, etape, message: 'Paiement momentanément indisponible. Réessayez plus tard.' });
  }
};
exports.formulaire = formulaire;
exports.stripe = stripe;
exports.appliquerSession = appliquerSession;
exports.lireSession = lireSession;
exports.noterVente = noterVente;
exports.cleVente = cleVente;
exports.SKU_ABONNEMENT = SKU_ABONNEMENT;
exports.estAbo = estAbo;
exports.expireAbo = expireAbo;
