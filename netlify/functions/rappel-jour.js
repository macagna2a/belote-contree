/* Rappel quotidien de la donne du jour — fonction Netlify planifiée (voir netlify.toml), sans dépendance.
   Chaque soir, une notification part vers les joueurs qui l'ont demandée (« Me rappeler la donne du jour »)
   et qui n'ont pas encore joué la donne du jour. Cette fonction ne peut pas être appelée depuis Internet. */
const G = require('../commun/google.js');
const { envoyerNotif, normal } = require('./amis.js');

exports.handler = async () => {
  if (!G.firebaseConfigure()) return { statusCode: 200, body: 'non configuré' };
  const acces = await G.jetonFirebase(), jour = G.jourParis();
  const fiches = await G.listerDocs(acces, 'amis');
  let envoyes = 0, vises = 0;
  for (const f of fiches) {
    const m = normal(f);
    if (!m.rappel || !m.jetons.length || m.jours[jour]) continue;
    vises++;
    const n = await envoyerNotif(m.jetons, 'Belote Contrée', 'La donne du jour vous attend : mêmes mains pour tous, comparez-vous à vos amis !', 'https://belote-verveine.netlify.app/?jour=1');
    envoyes += n.envoyes;
    if (n.morts.length) { const id = f.id; const d = normal(await G.lireDoc(acces, 'amis', id)); d.jetons = d.jetons.filter((x) => !n.morts.includes(x)); await G.ecrireDoc(acces, 'amis', id, d); }
  }
  return { statusCode: 200, body: JSON.stringify({ jour, vises, envoyes }) };
};
