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
const { ARTICLES } = require('./confirmer-achat.js');

const SITE = 'https://belote-verveine.netlify.app/';
const SKU_ABONNEMENT = 'coach';
const MARGE = 2 * 86400000;            // deux jours de marge après l'échéance (paiement du renouvellement en cours)
const prix = (sku) => (sku === SKU_ABONNEMENT || sku.indexOf('pack_') === 0 ? 499 : 199);
const NOMS = { coach: 'Abonnement Belote Contrée — 3 mois (jeu en ligne, Coach, niveau Expert)' };
const nomArticle = (sku) => NOMS[sku] || (sku.indexOf('systeme_') === 0 ? 'Système d\'annonces supplémentaire' : sku.indexOf('pack_') === 0 ? 'Pack de thème ' + sku.slice(5) : 'Thème ' + sku.replace('_', ' '));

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
      if (sku !== SKU_ABONNEMENT && !ARTICLES.includes(sku)) return G.rep(400, { ok: false });
      if (corps.renonce !== true) return G.rep(200, { ok: false, message: 'Cochez la case pour demander l\'accès immédiat.' });
      const d = await lireDroits();
      if (sku === SKU_ABONNEMENT && (d.famille || d.stripeExpire > t || d.coachExpire > t)) return G.rep(200, { ok: false, message: 'Vous avez déjà un abonnement en cours.' });
      if (sku !== SKU_ABONNEMENT && (d.famille || d.articles.includes(sku))) return G.rep(200, { ok: false, message: 'Vous possédez déjà cet article.' });
      const meta = { uid, sku, renonciation: new Date(t).toISOString() };
      const ligne = { price_data: { currency: 'eur', unit_amount: prix(sku), product_data: { name: nomArticle(sku) } }, quantity: 1 };
      if (sku === SKU_ABONNEMENT) ligne.price_data.recurring = { interval: 'month', interval_count: 3 };
      const s = await stripe('POST', 'checkout/sessions', {
        mode: sku === SKU_ABONNEMENT ? 'subscription' : 'payment',
        line_items: { 0: ligne },
        client_reference_id: uid,
        metadata: meta,
        ...(sku === SKU_ABONNEMENT ? { subscription_data: { metadata: meta } } : { payment_intent_data: { metadata: meta } }),
        ...(d.stripeClient ? { customer: d.stripeClient } : { customer_email: joueur.email || undefined }),
        ...(sku !== SKU_ABONNEMENT && !d.stripeClient ? { customer_creation: 'always' } : {}),
        locale: 'fr',
        success_url: SITE + '?paiement=ok&session={CHECKOUT_SESSION_ID}',
        cancel_url: SITE + '?paiement=annule',
        custom_text: { submit: { message: 'Vous avez demandé l\'accès immédiat au contenu et renoncé à votre droit de rétractation de 14 jours (art. L221-28 du Code de la consommation). Conditions : ' + SITE + 'conditions.html' } },
      });
      return G.rep(200, { ok: true, url: s.url });
    }

    if (corps.action === 'confirmer') {
      const id = String(corps.session || '');
      if (!/^cs_(test|live)_[A-Za-z0-9]{10,200}$/.test(id)) return G.rep(400, { ok: false });
      const s = await stripe('GET', 'checkout/sessions/' + id + '?expand[]=subscription');
      if (s.client_reference_id !== uid) return G.rep(403, { ok: false, message: 'Ce paiement appartient à un autre compte.' });
      if (s.status !== 'complete' || !['paid', 'no_payment_required'].includes(s.payment_status)) return G.rep(200, { ok: false, attente: true, message: 'Paiement non terminé.' });
      const sku = String((s.metadata && s.metadata.sku) || '');
      const d = await lireDroits();
      if (typeof s.customer === 'string') d.stripeClient = s.customer;
      if (sku === SKU_ABONNEMENT && s.subscription) { d.stripeAbo = s.subscription.id; d.stripeExpire = expireAbo(s.subscription); }
      else if (ARTICLES.includes(sku) && !d.articles.includes(sku)) d.articles.push(sku);
      await G.ecrireDoc(acces, 'droits', uid, d);
      return G.rep(200, { ok: true, sku, droits: d });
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
exports.expireAbo = expireAbo;
