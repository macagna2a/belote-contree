# Belote Contrée

Jeu de belote contrée : application web installable (PWA), jouable hors ligne, contre l'IA ou en ligne.

## Contenu

| Dossier | Rôle |
|---|---|
| `site/` | Le jeu publié : `index.html` (tout le jeu), `sw.js` (hors ligne), manifeste et icônes |
| `netlify/functions/confirmer-achat.js` | Vérifie et confirme auprès de Google les achats faits dans l'appli Android |
| `netlify/functions/compte.js` | Compte joueur : codes validés une fois par compte, suppression du compte |
| `netlify/commun/google.js` | Outils partagés par les deux fonctions (identité du joueur, base de données) |
| `docs/produits-play.csv` | Liste des produits à créer dans la Play Console (identifiants, noms, prix) |
| `netlify.toml` | Réglages de déploiement Netlify |

## Déploiement

Netlify est relié à ce dépôt : chaque modification de la branche `main` est mise en ligne automatiquement.
Aucune étape de construction : le dossier `site/` est publié tel quel.

## Variables d'environnement (Netlify), nécessaires seulement pour les achats

- `ANDROID_PACKAGE` : identifiant de l'appli Android
- `GOOGLE_SA_EMAIL` : adresse du compte de service Google
- `GOOGLE_SA_KEY` : clé privée du compte de service

Pour les comptes joueurs (Firebase) :

- `FIREBASE_SA_EMAIL` : adresse du compte de service Firebase
- `FIREBASE_SA_KEY` : sa clé privée

Ces valeurs ne doivent jamais être écrites dans ce dépôt.
