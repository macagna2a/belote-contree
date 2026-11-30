/* Compte joueur — fonction Netlify, sans dépendance.
   Le jeu envoie le jeton de connexion du joueur (Firebase) ; on le vérifie, puis :
     · action « code »      : valide un code de gratuité, une seule fois par compte, et inscrit le droit ;
     · action « ligne »     : décompte les parties en ligne d'essai du compte ;
     · action « supprimer » : efface les données du joueur et son compte.
   Les droits sont écrits dans Firestore par ce serveur uniquement : un joueur ne peut pas se les attribuer.

   Variables d'environnement (Netlify) :
     FIREBASE_SA_EMAIL  adresse du compte de service Firebase
     FIREBASE_SA_KEY    sa clé privée (bloc -----BEGIN PRIVATE KEY-----)
   Facultatives : CODE_MAX_ACCES, CODE_MAX_OFFRE3, CODE_MAX_OFFRE6 (nombre maximal de comptes par code). */
const G = require('../commun/google.js');

const JOUR = 86400000;
const LIGNE_OFFERTES = 5;        // parties en ligne offertes par compte, comme dans le jeu
// empreintes des codes : identiques à celles du jeu, les codes eux-mêmes ne figurent nulle part
const CODES = {
  '4u0o8o71i9': { nom: 'ACCES', max: 30 },
  '2jzz361iek': { nom: 'OFFRE3', max: 1000, duree: 90 * JOUR },
  '1jmdzvx0mrr': { nom: 'OFFRE6', max: 200, duree: 180 * JOUR },
};
function empreinte(str) {
  let h1 = 0xdeadbeef ^ 0x5bc0, h2 = 0x41c6ce57 ^ 0x5bc0;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const maxPour = (c) => { const v = parseInt(process.env['CODE_MAX_' + c.nom], 10); return v > 0 ? v : c.max; };

exports.handler = async (event) => {
  if (event.httpMethod !== 'POST') return G.rep(405, { ok: false });
  let corps;
  try { corps = JSON.parse(event.body || '{}'); } catch (e) { return G.rep(400, { ok: false, message: 'Demande illisible.' }); }
  if (!corps || typeof corps !== 'object') return G.rep(400, { ok: false, message: 'Demande illisible.' });
  if (!G.firebaseConfigure()) return G.rep(503, { ok: false, message: 'Les comptes ne sont pas encore activés sur le serveur.' });
  // contrôle de bon fonctionnement : la clé du serveur ouvre-t-elle bien la base ? (ne révèle aucune donnée)
  if (corps.action === 'etat') {
    try { const a = await G.jetonFirebase(); await G.lireDoc(a, 'compteurs', 'codes'); return G.rep(200, { ok: true }); }
    catch (e) { return G.rep(200, { ok: false, etape: String(e && e.message || 'inconnue') }); }
  }
  try {
    const joueur = await G.verifierJoueur(corps.idToken);
    if (!joueur) return G.rep(401, { ok: false, message: 'Connexion expirée : reconnectez-vous.' });
    const acces = await G.jetonFirebase();

    if (corps.action === 'code') {
      const saisi = String(corps.code || '').trim().toUpperCase().replace(/[^A-Z0-9-]/g, '').slice(0, 24);
      const code = CODES[empreinte('belote|' + saisi)];
      if (!saisi || !code) return G.rep(200, { ok: false, message: 'Code non reconnu.' });
      const droits = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      if (droits.codes[code.nom]) return G.rep(200, { ok: false, message: 'Ce code a déjà été utilisé sur ce compte.', droits });
      if (droits.famille && code.duree) return G.rep(200, { ok: false, message: 'Vous avez déjà l\'accès complet.', droits });
      const compteur = (await G.lireDoc(acces, 'compteurs', 'codes')) || {};
      const deja = Number(compteur[code.nom]) || 0;
      if (deja >= maxPour(code)) return G.rep(200, { ok: false, message: 'Ce code n\'est plus disponible.' });
      const maintenant = Date.now();
      if (code.duree) droits.offertExpire = maintenant + code.duree;      // le dernier code saisi remplace l'offre en cours
      else droits.famille = true;
      droits.codes[code.nom] = maintenant;
      await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      compteur[code.nom] = deja + 1;
      await G.ecrireDoc(acces, 'compteurs', 'codes', compteur);
      return G.rep(200, { ok: true, droits, message: code.duree ? Math.round(code.duree / (30 * JOUR)) + ' mois offerts.' : 'Accès complet activé.' });
    }

    // essai du jeu en ligne : le décompte est tenu ici, par compte, pour qu'effacer les données du navigateur ne le remette pas à zéro
    if (corps.action === 'ligne') {
      const droits = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      const t = Date.now();
      if (droits.famille || droits.offertExpire > t || droits.coachExpire > t) return G.rep(200, { ok: true, illimite: true });
      const cle = String(corps.cle || '').replace(/[^\w|.-]/g, '').slice(0, 48);
      if (!cle) return G.rep(200, { ok: true, reste: Math.max(0, LIGNE_OFFERTES - droits.ligne) });      // simple consultation
      if (droits.ligneCle === cle) return G.rep(200, { ok: true, reste: Math.max(0, LIGNE_OFFERTES - droits.ligne) });   // même partie : déjà comptée
      if (droits.ligne >= LIGNE_OFFERTES) return G.rep(200, { ok: false, reste: 0 });
      droits.ligne++; droits.ligneCle = cle;
      await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      return G.rep(200, { ok: true, reste: LIGNE_OFFERTES - droits.ligne });
    }

    if (corps.action === 'supprimer') {
      // amis : on retire le joueur des listes de ses amis, puis son code et sa fiche
      const am = await G.lireDoc(acces, 'amis', joueur.uid);
      if (am) {
        for (const uid of (Array.isArray(am.liste) ? am.liste : []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x))) {
          const lui = await G.lireDoc(acces, 'amis', uid);
          if (lui && Array.isArray(lui.liste) && lui.liste.includes(joueur.uid)) { lui.liste = lui.liste.filter((x) => x !== joueur.uid); await G.ecrireDoc(acces, 'amis', uid, lui); }
        }
        if (typeof am.code === 'string' && am.code) await G.supprimerDoc(acces, 'codesAmi', am.code);
        await G.supprimerDoc(acces, 'amis', joueur.uid);
      }
      await G.supprimerDoc(acces, 'joueurs', joueur.uid);
      await G.supprimerDoc(acces, 'droits', joueur.uid);
      await G.supprimerUtilisateur(acces, joueur.uid);
      return G.rep(200, { ok: true });
    }
    return G.rep(400, { ok: false, message: 'Action inconnue.' });
  } catch (e) {
    return G.rep(502, { ok: false, message: 'Service momentanément indisponible. Réessayez plus tard.' });
  }
};
