/* Webhook Stripe — Stripe prévient le serveur directement de chaque paiement, renouvellement, résiliation
   ou remboursement, sans dépendre du navigateur du joueur (onglet fermé, paiement sur un autre appareil…).
   Chaque message est authentifié par sa signature (STRIPE_WEBHOOK_SECRET, « whsec_… ») ; l'objet concerné
   est ensuite relu auprès de Stripe avec la clé secrète : seul ce que Stripe confirme est inscrit.

   Événements à cocher dans Stripe : checkout.session.completed, checkout.session.async_payment_succeeded,
   invoice.paid, customer.subscription.updated, customer.subscription.deleted, charge.refunded. */
const crypto = require('crypto');
const G = require('../commun/google.js');
const P = require('./stripe.js');

const TOLERANCE = 300; // secondes : un message plus ancien est refusé (rejeu)

function signatureValide(brut, entete, secret, maintenant) {
  if (!entete || !secret) return false;
  let t = 0; const sigs = [];
  for (const morceau of String(entete).split(',')) {
    const i = morceau.indexOf('='); if (i < 0) continue;
    const k = morceau.slice(0, i).trim(), v = morceau.slice(i + 1).trim();
    if (k === 't') t = parseInt(v, 10) || 0; else if (k === 'v1') sigs.push(v);
  }
  if (!t || !sigs.length || Math.abs((maintenant || Math.floor(Date.now() / 1000)) - t) > TOLERANCE) return false;
  const attendu = Buffer.from(crypto.createHmac('sha256', secret).update(t + '.' + brut, 'utf8').digest('hex'));
  return sigs.some((s) => { const b = Buffer.from(s); return b.length === attendu.length && crypto.timingSafeEqual(b, attendu); });
}

// l'abonnement relu chez Stripe met à jour l'échéance du compte auquel il appartient
async function majAbonnement(acces, idAbo) {
  const sub = await P.stripe('GET', 'subscriptions/' + idAbo);
  const uid = sub.metadata && sub.metadata.uid;
  if (!uid) return null;
  const d = G.normaliserDroits(await G.lireDoc(acces, 'droits', uid));
  if (d.stripeAbo && d.stripeAbo !== sub.id && d.stripeExpire > Date.now() && !['active', 'trialing', 'past_due'].includes(sub.status)) return { uid, sub }; // un autre abonnement en cours prime
  d.stripeAbo = sub.id; d.stripeExpire = P.expireAbo(sub);
  if (typeof sub.customer === 'string') d.stripeClient = sub.customer;
  await G.ecrireDoc(acces, 'droits', uid, d);
  return { uid, sub };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return G.rep(405, { ok: false });
  const secret = process.env.STRIPE_WEBHOOK_SECRET;
  if (!secret || !process.env.STRIPE_SECRET_KEY || !G.firebaseConfigure()) return G.rep(503, { ok: false });
  const brut = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : String(event.body || '');
  const h = event.headers || {};
  if (!signatureValide(brut, h['stripe-signature'] || h['Stripe-Signature'], secret)) return G.rep(400, { ok: false, etape: 'signature' });
  let ev; try { ev = JSON.parse(brut); } catch (e) { return G.rep(400, { ok: false }); }
  const o = (ev.data && ev.data.object) || {};
  try {
    const acces = await G.jetonFirebase();
    switch (ev.type) {
      case 'checkout.session.completed':
      case 'checkout.session.async_payment_succeeded': {
        if (!/^cs_(test|live)_/.test(String(o.id || ''))) break;
        await P.appliquerSession(acces, await P.lireSession(o.id));
        break;
      }
      case 'invoice.paid': {
        // renouvellement (et premier paiement) d'abonnement : relu chez Stripe avec la version d'API du jeu
        const inv = await P.stripe('GET', 'invoices/' + o.id);
        const idAbo = typeof inv.subscription === 'string' ? inv.subscription : inv.subscription && inv.subscription.id;
        if (!idAbo) break;
        const r = await majAbonnement(acces, idAbo);
        if (r && inv.amount_paid > 0) await P.noterVente(acces, P.cleVente(inv.payment_intent, inv.id), { uid: r.uid, sku: P.SKU_ABONNEMENT, montant: inv.amount_paid, le: (Number(inv.created) || 0) * 1000, type: inv.billing_reason === 'subscription_create' ? 'abonnement' : 'renouvellement' });
        break;
      }
      case 'customer.subscription.updated':
      case 'customer.subscription.deleted':
        if (/^sub_/.test(String(o.id || ''))) await majAbonnement(acces, o.id);
        break;
      case 'charge.refunded': {
        const ch = await P.stripe('GET', 'charges/' + o.id);
        const cle = P.cleVente(ch.payment_intent, ch.id);
        const v = await G.lireDoc(acces, 'ventes', cle);
        if (v) { v.rembourse = Number(ch.amount_refunded) || 0; await G.ecrireDoc(acces, 'ventes', cle, v); }
        // article remboursé en totalité : il est retiré du compte (l'abonnement, lui, s'arrête par sa résiliation)
        if (ch.refunded === true && ch.payment_intent) {
          const pi = await P.stripe('GET', 'payment_intents/' + (typeof ch.payment_intent === 'string' ? ch.payment_intent : ch.payment_intent.id));
          const uid = pi.metadata && pi.metadata.uid, sku = pi.metadata && pi.metadata.sku;
          if (uid && sku && sku !== P.SKU_ABONNEMENT) {
            const d = G.normaliserDroits(await G.lireDoc(acces, 'droits', uid));
            if (d.articles.includes(sku)) { d.articles = d.articles.filter((x) => x !== sku); await G.ecrireDoc(acces, 'droits', uid, d); }
          }
        }
        break;
      }
      default: break;
    }
    return G.rep(200, { ok: true });
  } catch (e) {
    // Stripe renverra le message plus tard (jusqu'à 3 jours) : rien n'est perdu
    return G.rep(500, { ok: false, etape: e.statut ? 'stripe-' + e.statut : 'traitement' });
  }
};
exports.signatureValide = signatureValide;
