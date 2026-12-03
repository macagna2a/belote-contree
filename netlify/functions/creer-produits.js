/* Création des produits ponctuels (thèmes) dans Google Play — fonction Netlify, sans dépendance.
   L'import par fichier CSV n'existe plus dans la Play Console : les produits se créent un par un ou par l'API.
   Réservé à un compte joueur ayant l'accès complet (l'éditeur). Sans risque à relancer : un produit qui existe
   déjà est simplement remis à jour avec les mêmes valeurs.

   Demande : { idToken, noms: { <id produit>: <nom affiché> }, debut, nombre, essai }
     · essai:true  → ne crée rien : vérifie la clé, convertit les prix et montre le premier produit tel qu'il serait envoyé ;
     · sinon       → crée « nombre » produits à partir du rang « debut », puis les active.
   Prix : 1,99 € la pièce, 4,99 € le pack, toutes taxes comprises dans la zone euro ; ailleurs, conversion de Google. */
const G = require('../commun/google.js');
const { ARTICLES, jetonGoogle, paquetAndroid, prixCentimes } = require('./confirmer-achat.js');
const rep = G.rep;
// produits créés dans Google Play : le catalogue du jeu + l'image de tapis personnalisé (3 €, consommable, v149)
const PRODUITS = ARTICLES.concat(['tapis_image']);
const NOMS_FIXES = { tapis_image: 'Tapis personnalisé — une image' };

const API = 'https://androidpublisher.googleapis.com/androidpublisher/v3/applications/';
const OPTION = 'achat';
const TVA_REFERENCE = 1.2;                    // la conversion de Google part d'un prix hors taxes
const prixTTC = (id) => prixCentimes(id) / 100;
const argent = (devise, montant) => { const c = Math.round(montant * 100); return { currencyCode: devise, units: String(Math.floor(c / 100)), nanos: (c % 100) * 10000000 }; };
const propre = (s, n) => String(s || '').replace(/[<>\u0000-\u001f]/g, '').trim().slice(0, n);

async function google(url, methode, entetes, corps) {
  const r = await fetch(url, { method: methode, headers: Object.assign({ 'Content-Type': 'application/json' }, entetes), body: corps ? JSON.stringify(corps) : undefined });
  let j = null; try { j = await r.json(); } catch (e) {}
  if (!r.ok) { const e = new Error((j && j.error && j.error.message) || ('HTTP ' + r.status)); e.statut = r.status; throw e; }
  return j || {};
}

// prix par pays pour un prix TTC en euros : conversion de Google, et le prix exact voulu partout où l'on paie en euros
async function prixParPays(racine, entetes, ttc) {
  const c = await google(racine + '/pricing:convertRegionPrices', 'POST', entetes, { price: argent('EUR', Math.round(ttc / TVA_REFERENCE * 100) / 100) });
  const pays = Object.keys(c.convertedRegionPrices || {}).map((k) => {
    const p = c.convertedRegionPrices[k].price || {};
    return { regionCode: c.convertedRegionPrices[k].regionCode || k, price: p.currencyCode === 'EUR' ? argent('EUR', ttc) : p, availability: 'AVAILABLE' };
  });
  if (!pays.length || !c.regionVersion || !c.regionVersion.version) throw new Error('conversion des prix sans résultat');
  const autres = c.convertedOtherRegionsPrice || {};
  return { pays, version: c.regionVersion.version, nouveaux: { usdPrice: autres.usdPrice, eurPrice: autres.eurPrice, availability: 'AVAILABLE' } };
}

function produit(paquet, id, nom, prix) {
  return {
    packageName: paquet, productId: id,
    listings: [{ languageCode: 'fr-FR', title: propre(nom, 55) || id, description: propre(id.indexOf('pack_') === 0 ? 'Pack : le tapis, le dos et les faces de cartes du thème.' : 'Personnalisation du jeu : ' + (propre(nom, 120) || id) + '.', 200) }],
    purchaseOptions: [{ purchaseOptionId: OPTION, buyOption: { legacyCompatible: true }, regionalPricingAndAvailabilityConfigs: prix.pays, newRegionsConfig: prix.nouveaux }],
  };
}

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return rep(405, { ok: false });
  let corps; try { corps = JSON.parse(event.body || '{}'); } catch (e) { return rep(400, { ok: false, message: 'Demande illisible.' }); }
  if (!corps || typeof corps !== 'object') return rep(400, { ok: false, message: 'Demande illisible.' });
  if (!G.firebaseConfigure()) return rep(503, { ok: false, message: 'Les comptes ne sont pas activés sur le serveur.' });
  let etape = 'identité';
  try {
    const joueur = await G.verifierJoueur(corps.idToken);
    if (!joueur) return rep(401, { ok: false, message: 'Connexion expirée : reconnectez-vous.' });
    const droits = G.normaliserDroits(await G.lireDoc(await G.jetonFirebase(), 'droits', joueur.uid));
    if (!droits.famille) return rep(403, { ok: false, message: 'Réservé à l\'éditeur.' });

    const paquet = paquetAndroid(), racine = API + encodeURIComponent(paquet);
    const noms = (corps.noms && typeof corps.noms === 'object') ? corps.noms : {};
    const debut = Math.max(0, parseInt(corps.debut, 10) || 0), nombre = Math.max(1, Math.min(10, parseInt(corps.nombre, 10) || 10));
    const lot = PRODUITS.slice(debut, debut + nombre);
    etape = 'clé du compte de service';
    const entetes = { Authorization: 'Bearer ' + await jetonGoogle() };
    etape = 'conversion des prix';
    const prix = {};
    for (const ttc of [1.99, 4.99, 3]) if (corps.essai || lot.some((id) => prixTTC(id) === ttc)) prix[ttc] = await prixParPays(racine, entetes, ttc);

    if (corps.essai) {
      const id = ARTICLES[0], ex = produit(paquet, id, noms[id], prix[prixTTC(id)]);
      const fr = (p) => { const x = (p.pays.find((q) => q.regionCode === 'FR') || {}).price || {}; return x.units + ',' + String((x.nanos || 0) / 10000000).padStart(2, '0') + ' ' + x.currencyCode; };
      return rep(200, { ok: true, essai: true, paquet, total: PRODUITS.length, pays: prix[1.99].pays.length, version: prix[1.99].version,
        france: { piece: fr(prix[1.99]), pack: fr(prix[4.99]) }, exemple: { productId: ex.productId, titre: ex.listings[0].title, option: OPTION } });
    }

    etape = 'création';
    const faits = [], erreurs = [];
    await Promise.all(lot.map(async (id) => {
      const p = prix[prixTTC(id)];
      try {
        await google(racine + '/onetimeproducts/' + encodeURIComponent(id) + '?allowMissing=true&updateMask=listings,purchaseOptions&regionsVersion.version=' + encodeURIComponent(p.version) +
          '&latencyTolerance=PRODUCT_UPDATE_LATENCY_TOLERANCE_LATENCY_TOLERANT', 'PATCH', entetes, produit(paquet, id, NOMS_FIXES[id] || noms[id], p));
        faits.push(id);
      } catch (e) { erreurs.push({ id, etape: 'création', statut: e.statut || 0, message: String(e.message).slice(0, 300) }); }
    }));
    etape = 'activation';
    let actifs = 0;
    if (faits.length) {
      try {
        await google(racine + '/oneTimeProducts/-/purchaseOptions:batchUpdateStates', 'POST', entetes,
          { requests: faits.map((id) => ({ activatePurchaseOptionRequest: { packageName: paquet, productId: id, purchaseOptionId: OPTION, latencyTolerance: 'PRODUCT_UPDATE_LATENCY_TOLERANCE_LATENCY_TOLERANT' } })) });
        actifs = faits.length;
      } catch (e) { erreurs.push({ id: '(lot)', etape: 'activation', statut: e.statut || 0, message: String(e.message).slice(0, 300) }); }
    }
    return rep(200, { ok: erreurs.length === 0, debut, traites: lot.length, crees: faits.length, actifs, total: PRODUITS.length, suite: debut + lot.length < PRODUITS.length ? debut + lot.length : null, erreurs });
  } catch (e) {
    return rep(200, { ok: false, etape, statut: e.statut || 0, message: String(e && e.message || 'erreur').slice(0, 300) });
  }
};
