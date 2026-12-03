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
const NORMAL_MAX = 3, NORMAL_FENETRE = 12 * 3600000;     // niveau Normal sans abonnement : 3 parties par 12 heures
// compte une partie au niveau Normal ; renvoie false si la limite est atteinte (une même partie ne compte qu'une fois)
function compterNormale(droits, cle, t) {
  const garde = []; droits.normales.forEach((x, i) => { if (t - x < NORMAL_FENETRE) garde.push(i); });
  droits.normales = garde.map((i) => droits.normales[i]); droits.normalesCles = garde.map((i) => droits.normalesCles[i]);
  if (droits.normalesCles.includes(cle)) return { ok: true, change: false };
  if (droits.normales.length >= NORMAL_MAX) return { ok: false };
  droits.normales.push(t); droits.normalesCles.push(cle); return { ok: true, change: true };
}
const MOIS_TESTEURS = 3, MAX_TESTEURS = Number(process.env.MAX_TESTEURS) || 30;   // test fermé : accès offert à chaque testeur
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

const cleEmail = (e) => { const v = String(e || '').trim().toLowerCase(); return /^[^\s@\/]{1,64}@[^\s@\/]{1,190}\.[a-z]{2,}$/.test(v) ? v : ''; };
// accès offert par l'éditeur : accès complet sans limite, N mois (ajoutés à l'offre en cours), ou retrait
function appliquerCadeau(droits, cad) {
  const t = Date.now();
  if (cad.type === 'famille') droits.famille = true;
  else if (cad.type === 'retirer') { droits.famille = false; droits.offertExpire = 0; }
  else droits.offertExpire = Math.max(t, droits.offertExpire || 0) + Math.max(1, Math.min(24, Number(cad.mois) || 0)) * 30 * JOUR;
  droits.codes.EDITEUR = t;
  return droits;
}
function decrire(d) {
  if (d.famille) return 'Accès complet sans limite de durée activé.';
  if (d.offertExpire > Date.now()) return 'Accès offert jusqu\'au ' + new Date(d.offertExpire).toLocaleDateString('fr-FR', { timeZone: 'Europe/Paris' }) + '.';
  return 'Accès retiré : le joueur revient à l\'offre gratuite.';
}

// ventes sur le site (Stripe), en centimes, remboursements déduits : total, 30 derniers jours, mois en cours, par type
// parcours d'achat (v123) : essai de 5 parties lu dans la progression des joueurs (compteur et options essayées)
const OPTIONS_ESSAI = ['coach', 'appr', 'coachee', 'demo', 'expert', 'style', 'systemes', 'quiz', 'ligne'];
function aboActif(d, t) { return !!(d.famille || d.offertExpire > t || d.coachExpire > t || d.stripeExpire > t); }
function resumeParcours(joueurs, droits, t) {
  const r = { comptes: joueurs.length, essaisCommences: 0, essaisEnCours: 0, essaisTermines: 0, abonnes: 0, acheteursSysteme: 0, options: {} };
  for (const o of OPTIONS_ESSAI) r.options[o] = 0;
  for (const j of joueurs) {
    const e = (j && j.essais && typeof j.essais === 'object') ? j.essais : {};
    const n = Number.isFinite(+e.parties) ? +e.parties : 5;
    if (n < 5) r.essaisCommences++;
    if (n > 0 && n < 5) r.essaisEnCours++;
    if (n <= 0) r.essaisTermines++;
    if (Array.isArray(e.utilise)) for (const o of e.utilise) if (OPTIONS_ESSAI.includes(o)) r.options[o]++;
  }
  for (const x of droits) {
    if (x.coachExpire > t || x.stripeExpire > t) r.abonnes++;
    if ((x.articles || []).some((a) => /^(sysachat_|syslibre_)/.test(a))) r.acheteursSysteme++;
  }
  return r;
}
function resumeVentes(ventes, t) {
  const J = 86400000, debutMois = new Date(new Date(t).getFullYear(), new Date(t).getMonth(), 1).getTime();
  const net = (v) => Math.max(0, (Number(v.montant) || 0) - (Number(v.rembourse) || 0));
  const r = { nombre: 0, total: 0, nombre30: 0, total30: 0, totalMois: 0, abonnements: 0, renouvellements: 0, articles: 0, remboursements: 0, derniere: 0 };
  for (const v of ventes) {
    if (!v || !(Number(v.montant) > 0)) continue;
    r.nombre++; r.total += net(v);
    if (v.le > t - 30 * J) { r.nombre30++; r.total30 += net(v); }
    if (v.le >= debutMois) r.totalMois += net(v);
    if (v.type === 'renouvellement') r.renouvellements++; else if (v.type === 'abonnement') r.abonnements++; else r.articles++;
    if (Number(v.rembourse) > 0) r.remboursements++;
    r.derniere = Math.max(r.derniere, Number(v.le) || 0);
  }
  return r;
}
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
  // places restantes de l'offre des testeurs : l'écran de connexion de l'appli ne l'annonce que s'il en reste (ne révèle qu'un nombre)
  if (corps.action === 'places') {
    if (String(process.env.TESTEURS_OFFERTS || '').toLowerCase() === 'non') return G.rep(200, { ok: true, places: 0 });
    try { const a = await G.jetonFirebase(); const c = (await G.lireDoc(a, 'compteurs', 'codes')) || {}; return G.rep(200, { ok: true, places: Math.max(0, MAX_TESTEURS - (Number(c.TESTEUR) || 0)) }); }
    catch (e) { return G.rep(200, { ok: false, places: 0 }); }
  }
  try {
    const joueur = await G.verifierJoueur(corps.idToken);
    if (!joueur) return G.rep(401, { ok: false, message: 'Connexion expirée : reconnectez-vous.' });
    const acces = await G.jetonFirebase();

    // cadeau en attente pour l'adresse de ce joueur (accès offert par l'éditeur avant sa première connexion)
    if (corps.action === 'cadeau') {
      const cle = cleEmail(joueur.email);
      if (!cle || !joueur.emailVerifie) return G.rep(200, { ok: true, applique: false });
      const cad = await G.lireDoc(acces, 'cadeaux', cle);
      if (!cad) return G.rep(200, { ok: true, applique: false });
      const droits = appliquerCadeau(G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid)), cad);
      await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      await G.supprimerDoc(acces, 'cadeaux', cle);
      return G.rep(200, { ok: true, applique: true, droits });
    }

    // outils de l'éditeur : liste des comptes, offre ou retrait d'un accès
    if (['offrir', 'liste', 'pseudo-reset', 'tableau'].includes(corps.action)) {
      const moi = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      const editeurs = String(process.env.EDITEURS || '').toLowerCase().split(/[\s,;]+/).filter(Boolean);
      const autorise = editeurs.length ? (joueur.emailVerifie && editeurs.includes(cleEmail(joueur.email))) : moi.famille;
      if (!autorise) return G.rep(403, { ok: false, message: 'Réservé à l\'éditeur.' });
    }
    if (corps.action === 'liste') {
      const [comptes, tous, attente, fiches] = await Promise.all([G.listerUtilisateurs(acces), G.listerDocs(acces, 'droits'), G.listerDocs(acces, 'cadeaux'), G.listerDocs(acces, 'amis').catch(() => [])]);
      const pseudoDe = {}; for (const f of fiches) if (f && typeof f.pseudo === 'string') pseudoDe[f.id] = f.pseudo.slice(0, 16);
      const parUid = {}; for (const d of tous) parUid[d.id] = G.normaliserDroits(d);
      const t = Date.now();
      const joueurs = comptes.map((c) => { const d = parUid[c.uid] || G.normaliserDroits(null);
        const niveau = d.famille ? 'famille' : (d.coachExpire > t || d.stripeExpire > t) ? 'abonne' : d.offertExpire > t ? 'offert' : 'gratuit';
        return { uid: c.uid, email: c.email, nom: c.nom, pseudo: pseudoDe[c.uid] || '', cree: c.cree, vu: c.vu, acces: niveau, jusqua: niveau === 'abonne' ? Math.max(d.coachExpire, d.stripeExpire) : niveau === 'offert' ? d.offertExpire : 0, ligne: d.ligne, articles: d.articles.length };
      }).sort((a, b) => (b.vu || 0) - (a.vu || 0));
      return G.rep(200, { ok: true, joueurs, attente: attente.map((x) => ({ email: x.id, type: x.type, mois: x.mois || 0, le: x.le || 0 })) });
    }
    // modération : le pseudo est effacé, le joueur devra en choisir un autre avant de rejouer en ligne
    if (corps.action === 'pseudo-reset') {
      const uid = String(corps.uid || '');
      if (!/^[A-Za-z0-9_-]{1,128}$/.test(uid)) return G.rep(400, { ok: false });
      const f = await G.lireDoc(acces, 'amis', uid);
      if (!f || !f.pseudo) return G.rep(200, { ok: false, message: 'Ce joueur n\'a pas de pseudo.' });
      const cp = G.clePseudo(f.pseudo), pd = cp ? await G.lireDoc(acces, 'pseudos', cp) : null;
      if (pd && pd.uid === uid) await G.supprimerDoc(acces, 'pseudos', cp);
      const ancien = f.pseudo; f.pseudo = ''; await G.ecrireDoc(acces, 'amis', uid, f);
      return G.rep(200, { ok: true, message: 'Pseudo « ' + ancien + ' » effacé : le joueur en choisira un autre.' });
    }
    // tableau de bord de l'éditeur
    if (corps.action === 'tableau') {
      const [comptes, tous, fiches, joueurs, ventes, achatsPlay] = await Promise.all([G.listerUtilisateurs(acces), G.listerDocs(acces, 'droits'), G.listerDocs(acces, 'amis').catch(() => []), G.listerDocs(acces, 'joueurs').catch(() => []), G.listerDocs(acces, 'ventes').catch(() => []), G.listerDocs(acces, 'achats').catch(() => [])]);
      const t = Date.now(), J = 86400000, auj = G.jourParis();
      const depuis = (champ, n) => comptes.filter((c) => c[champ] > t - n * J).length;
      const d = tous.map((x) => G.normaliserDroits(x));
      let donnes = 0, parties = 0, gagnees = 0; for (const j of joueurs) { const s = (j && j.stats) || {}; donnes += +s.donnes || 0; parties += +s.parties || 0; gagnees += +s.gagnees || 0; }
      return G.rep(200, { ok: true, tableau: {
        comptes: comptes.length, nouveaux7: depuis('cree', 7), nouveaux30: depuis('cree', 30), actifs1: depuis('vu', 1), actifs7: depuis('vu', 7), actifs30: depuis('vu', 30),
        abonnes: d.filter((x) => x.coachExpire > t || x.stripeExpire > t).length, abonnesSite: d.filter((x) => x.stripeExpire > t).length, offerts: d.filter((x) => !x.famille && x.offertExpire > t).length, famille: d.filter((x) => x.famille).length,
        essaisEpuises: d.filter((x) => x.ligne >= LIGNE_OFFERTES && !x.famille && !(x.coachExpire > t) && !(x.offertExpire > t)).length, partiesEnLigneEssai: d.reduce((a, x) => a + x.ligne, 0),
        acheteurs: d.filter((x) => x.articles.length).length, articles: d.reduce((a, x) => a + x.articles.length, 0),
        pseudos: fiches.filter((f) => f && f.pseudo).length, notifs: fiches.filter((f) => f && Array.isArray(f.jetons) && f.jetons.length).length, rappels: fiches.filter((f) => f && f.rappel === true).length,
        jourAujourdhui: fiches.filter((f) => f && f.jours && f.jours[auj]).length, donnes, parties, gagnees,
        site: resumeVentes(ventes, t), play: { achats: achatsPlay.length, abonnements: achatsPlay.filter((a) => a.sku === 'coach').length, achats30: achatsPlay.filter((a) => a.le > t - 30 * J).length },
        parcours: resumeParcours(joueurs, d, t) } });
    }
    if (corps.action === 'offrir') {
      const cle = cleEmail(corps.email);
      if (!cle) return G.rep(200, { ok: false, message: 'Adresse e-mail invalide.' });
      const type = ['famille', 'retirer', 'mois'].includes(corps.type) ? corps.type : '';
      const mois = Math.max(1, Math.min(24, parseInt(corps.mois, 10) || 0));
      if (!type) return G.rep(200, { ok: false, message: 'Choix invalide.' });
      const cad = { type, mois: type === 'mois' ? mois : 0, le: Date.now() };
      const u = await G.trouverUtilisateur(acces, cle);
      if (u) {
        const droits = appliquerCadeau(G.normaliserDroits(await G.lireDoc(acces, 'droits', u.uid)), cad);
        await G.ecrireDoc(acces, 'droits', u.uid, droits);
        await G.supprimerDoc(acces, 'cadeaux', cle);
        return G.rep(200, { ok: true, enAttente: false, message: decrire(droits) });
      }
      if (type === 'retirer') { await G.supprimerDoc(acces, 'cadeaux', cle); return G.rep(200, { ok: true, enAttente: false, message: 'Aucun compte avec cette adresse : rien à retirer (cadeau en attente annulé s\'il y en avait un).' }); }
      await G.ecrireDoc(acces, 'cadeaux', cle, cad);
      return G.rep(200, { ok: true, enAttente: true, message: 'Pas encore de compte avec cette adresse : l\'accès lui sera donné à sa première connexion avec cette adresse.' });
    }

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

    // test fermé Google Play : chaque testeur qui se connecte depuis l'appli reçoit 3 mois d'accès complet, une seule fois par compte.
    // Plafonné (MAX_TESTEURS) ; à couper à la sortie publique avec la variable TESTEURS_OFFERTS=non.
    if (corps.action === 'testeur') {
      if (String(process.env.TESTEURS_OFFERTS || '').toLowerCase() === 'non') return G.rep(200, { ok: false, message: 'Offre des testeurs terminée.' });
      if (!joueur.emailVerifie) return G.rep(200, { ok: false, message: 'Adresse e-mail non vérifiée.' });
      const droits = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      if (droits.codes.TESTEUR) return G.rep(200, { ok: true, deja: true });
      if (droits.famille) return G.rep(200, { ok: true, deja: true });
      const compteur = (await G.lireDoc(acces, 'compteurs', 'codes')) || {};
      const deja = Number(compteur.TESTEUR) || 0;
      if (deja >= MAX_TESTEURS) return G.rep(200, { ok: false, message: 'Places de testeurs épuisées.' });
      const t = Date.now();
      droits.offertExpire = Math.max(t, droits.offertExpire || 0) + MOIS_TESTEURS * 30 * JOUR;
      droits.codes.TESTEUR = t;
      await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      compteur.TESTEUR = deja + 1;
      await G.ecrireDoc(acces, 'compteurs', 'codes', compteur);
      return G.rep(200, { ok: true, nouveau: true, message: MOIS_TESTEURS + ' mois offerts aux testeurs.' });
    }

    // essai du jeu en ligne : le décompte est tenu ici, par compte, pour qu'effacer les données du navigateur ne le remette pas à zéro
    // table privée d'un abonné : il l'annonce, ses amis y jouent sans abonnement ni essai (vérifié ici, jamais sur la parole du jeu)
    if (corps.action === 'table') {
      const code = String(corps.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (code.length < 3) return G.rep(400, { ok: false });
      const dh = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      if (!aboActif(dh, Date.now())) return G.rep(200, { ok: false });
      await G.ecrireDoc(acces, 'tables', code, { hote: joueur.uid, le: Date.now() });
      return G.rep(200, { ok: true });
    }
    // systèmes d'annonces personnels : gardés sur le compte, quel que soit l'abonnement (seul leur usage dépend des droits)
    if (corps.action === 'systemes-lire') {
      const d = await G.lireDoc(acces, 'systemes', joueur.uid);
      return G.rep(200, { ok: true, liste: d && Array.isArray(d.liste) ? d.liste : [], supprimes: d && Array.isArray(d.supprimes) ? d.supprimes : [] });
    }
    if (corps.action === 'systemes-ecrire') {
      const liste = Array.isArray(corps.liste) ? corps.liste : null;
      const supprimes = (Array.isArray(corps.supprimes) ? corps.supprimes : []).filter((x) => typeof x === 'string' && /^[\w-]{1,40}$/.test(x)).slice(-200);
      if (!liste || liste.length > 40) return G.rep(400, { ok: false, message: 'Liste de systèmes invalide.' });
      const propre = liste.filter((x) => x && typeof x === 'object' && typeof x.id === 'string' && /^[\w-]{1,40}$/.test(x.id) && typeof x.nom === 'string' && Array.isArray(x.ouvertures) && Array.isArray(x.reponses));
      if (propre.length !== liste.length) return G.rep(400, { ok: false, message: 'Liste de systèmes invalide.' });
      if (JSON.stringify(propre).length > 200000) return G.rep(413, { ok: false, message: 'Systèmes trop volumineux.' });
      await G.ecrireDoc(acces, 'systemes', joueur.uid, { liste: propre, supprimes, maj: Date.now() });
      return G.rep(200, { ok: true });
    }
    // tapis personnalisé (v149) : poser une nouvelle image consomme une image payée ; réservé aux abonnés
    if (corps.action === 'image-tapis') {
      const d = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid)), t = Date.now();
      if (!aboActif(d, t)) return G.rep(200, { ok: false, abonnement: true, message: 'Le tapis personnalisé est réservé aux abonnés.' });
      if (d.creditsImage < 1) return G.rep(200, { ok: false, credits: 0, message: 'Achetez une image (3 €) pour personnaliser le tapis.' });
      d.creditsImage -= 1;
      await G.ecrireDoc(acces, 'droits', joueur.uid, d);
      return G.rep(200, { ok: true, credits: d.creditsImage });
    }
    if (corps.action === 'normale') {
      const droits = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      const t = Date.now();
      if (aboActif(droits, t)) return G.rep(200, { ok: true, illimite: true });
      const cle = String(corps.cle || '').replace(/[^\w|.-]/g, '').slice(0, 48);
      if (!cle) return G.rep(400, { ok: false });
      const r = compterNormale(droits, cle, t);
      if (r.change) await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      return G.rep(200, { ok: r.ok, limite: !r.ok, normales: droits.normales, normalesCles: droits.normalesCles });
    }
    if (corps.action === 'ligne') {
      const droits = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      const t = Date.now();
      if (aboActif(droits, t)) return G.rep(200, { ok: true, illimite: true });
      const codeT = String(corps.table || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 12);
      if (codeT.length >= 3) {
        const tb = await G.lireDoc(acces, 'tables', codeT).catch(() => null);
        if (tb && tb.hote && tb.hote !== joueur.uid && t - (+tb.le || 0) < 24 * 3600000 && aboActif(G.normaliserDroits(await G.lireDoc(acces, 'droits', tb.hote)), t)) {
          // à la table d'un abonné : gratuit, mais compté dans les 3 parties par 12 heures (sauf pendant l'essai)
          const cleL = 'L' + String(corps.cle || '').replace(/[^\w|.-]/g, '').slice(0, 46);
          if (corps.essai === true || cleL === 'L') return G.rep(200, { ok: true, invite: true });
          const r = compterNormale(droits, cleL, t);
          if (!r.ok) return G.rep(200, { ok: false, limite: true });
          if (r.change) await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
          return G.rep(200, { ok: true, invite: true });
        }
      }
      const cle = String(corps.cle || '').replace(/[^\w|.-]/g, '').slice(0, 48);
      if (!cle) return G.rep(200, { ok: true, reste: Math.max(0, LIGNE_OFFERTES - droits.ligne) });      // simple consultation
      if (droits.ligneCle === cle) return G.rep(200, { ok: true, reste: Math.max(0, LIGNE_OFFERTES - droits.ligne) });   // même partie : déjà comptée
      if (droits.ligne >= LIGNE_OFFERTES) return G.rep(200, { ok: false, reste: 0 });
      droits.ligne++; droits.ligneCle = cle;
      await G.ecrireDoc(acces, 'droits', joueur.uid, droits);
      return G.rep(200, { ok: true, reste: LIGNE_OFFERTES - droits.ligne });
    }

    if (corps.action === 'supprimer') {
      // abonnement payé sur le site : résilié d'abord (sinon il continuerait d'être prélevé sans compte pour en profiter)
      const dr = G.normaliserDroits(await G.lireDoc(acces, 'droits', joueur.uid));
      if (dr.stripeAbo && dr.stripeExpire > Date.now() && process.env.STRIPE_SECRET_KEY) {
        try { await require('./stripe.js').stripe('DELETE', 'subscriptions/' + dr.stripeAbo); }
        catch (e) { if (e.statut !== 404) return G.rep(200, { ok: false, message: 'Impossible de résilier votre abonnement pour le moment : réessayez dans quelques minutes.' }); }
      }
      // amis : on retire le joueur des listes de ses amis, puis son code et sa fiche
      const am = await G.lireDoc(acces, 'amis', joueur.uid);
      if (am) {
        for (const uid of (Array.isArray(am.liste) ? am.liste : []).filter((x) => typeof x === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(x))) {
          const lui = await G.lireDoc(acces, 'amis', uid);
          if (lui && Array.isArray(lui.liste) && lui.liste.includes(joueur.uid)) { lui.liste = lui.liste.filter((x) => x !== joueur.uid); await G.ecrireDoc(acces, 'amis', uid, lui); }
        }
        if (typeof am.code === 'string' && am.code) await G.supprimerDoc(acces, 'codesAmi', am.code);
        if (typeof am.pseudo === 'string' && am.pseudo) { const cp = G.clePseudo(am.pseudo); const pd = cp ? await G.lireDoc(acces, 'pseudos', cp) : null; if (pd && pd.uid === joueur.uid) await G.supprimerDoc(acces, 'pseudos', cp); }
        await G.supprimerDoc(acces, 'amis', joueur.uid);
      }
      await G.supprimerDoc(acces, 'joueurs', joueur.uid);
      await G.supprimerDoc(acces, 'systemes', joueur.uid);
      await G.supprimerDoc(acces, 'droits', joueur.uid);
      const ce = cleEmail(joueur.email); if (ce) await G.supprimerDoc(acces, 'cadeaux', ce);
      await G.supprimerUtilisateur(acces, joueur.uid);
      return G.rep(200, { ok: true });
    }
    return G.rep(400, { ok: false, message: 'Action inconnue.' });
  } catch (e) {
    return G.rep(502, { ok: false, message: 'Service momentanément indisponible. Réessayez plus tard.' });
  }
};
exports.resumeVentes = resumeVentes;
exports.resumeParcours = resumeParcours;
