# Site K.vnx

Site statique de présentation de K.vnx pour GitHub Pages
(`https://craken15.github.io/librecalc-site/`).

- `index.html` : présentation, téléchargements, guide d'installation et envoi de `.nwa` par WebUSB.
- `styles.css` / `app.js` : styles et communication WebUSB avec K.vnx.
- `downloads/` : bootloader, firmware, pack complet (`k.vnx*.dfu`) et empreintes SHA-256.

## Test local

```sh
python3 -m http.server 8000
```

Ouvrir http://127.0.0.1:8000/. WebUSB demande Chrome ou Edge sur ordinateur.
La calculatrice doit afficher l'écran « calculatrice connectée » (K.vnx démarré,
pas le bootloader).

## Protocole USB utilisé

Le site parle au canal bulk du fabricant (VID `0x0483`, PID `0xa291`, interface classe
`0xFF`, endpoints `0x01` OUT / `0x81` IN, paquets de 64 octets).

Requête :

```
"LCFT" | commande (1 octet) | longueur du nom (1 octet) | longueur des données (u32 LE)
       | nom | données
```

Réponse :

```
"LCFT" | statut (1 octet) | longueur de la charge utile (u32 LE) | charge utile
```

Commandes : `P` (0x50) pour envoyer un fichier `nom` + `données` (32 Ko max),
`L` (0x4C) pour lister les fichiers. Statuts : 0 OK, 1 demande invalide,
2 nom invalide, 3 stockage plein, 4 fichier trop grand, 5 fichier `.nwa` invalide
ou incompatible, 6 plus de place pour une appli.

Un fichier `.nwa` est lié par le noyau puis installé comme appli (visible dans l'accueil).
Les autres fichiers sont enregistrés dans le stockage sous `files/<nom>`.

## Déploiement GitHub Pages

Le dépôt `Craken15/librecalc-site` publie la branche `main` à la racine.
Aller dans **Settings → Pages → Build and deployment** et choisir **Deploy from a branch**,
branche `main`, dossier `/ (root)`.

Licence : GPL-3.0-only.
