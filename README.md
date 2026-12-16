# Site K.vnx

Site statique de présentation de K.vnx pour GitHub Pages
(`https://craken15.github.io/librecalc-site/`).

- `index.html` : présentation, téléchargements, guide d'installation et envoi de `.nwa` par WebUSB.
- `styles.css` / `app.js` : styles et communication WebUSB avec K.vnx.
- `linker.js` / `linker_stubs.js` : liaison des `.nwa` EADK dans le navigateur (même disposition et mêmes relocations que le noyau K.vnx).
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

Commandes :

- `N` (0x4E) : demande un slot flash pour un `.nwa` (nom + taille de l'image liée en
  `longueur des données`). La réponse contient l'adresse du slot (u32 LE) dans sa charge utile.
- `D` (0x44) : envoie un `.nwa` en flux ; `longueur des données` vaut 4, la charge utile
  commence par le CRC32 (u32 LE) de l'image liée, suivie immédiatement de l'image brute.
  Le noyau écrit directement en flash externe, vérifie le CRC et l'en-tête, puis répond.
- `P` (0x50) : ancien envoi d'un fichier `nom` + `données` en un paquet (32 Ko max).
- `L` (0x4C) : liste les fichiers.
- `A` (0x41) : liste les applis `.nwa` installées et la carte des blocs. La charge utile
  contient `total_blocs` (u32), `taille_bloc` (u32), `blocs_occupés` (u64), `nombre` (u32),
  puis pour chaque appli `adresse` (u32), `taille` (u32), `blocs` (u32), `longueur_nom` (u32)
  et le nom d'origine (fichier `.nwa`).
- `X` (0x58) : supprime une appli `.nwa` par son nom d'origine (nom seul, sans données) et
  efface ses blocs.

Le site lie d'abord le `.nwa` dans le navigateur (`linker.js`) pour connaître sa taille finale
et ses relocations, puis utilise `N` puis `D`. Il peut mettre plusieurs fichiers dans une file
et les envoyer l'un après l'autre. Limite : 30 blocs de 64 Ko, soit environ
1,87 Mio (1 966 080 octets) pour l'image liée ; 160 Ko de RAM pour l'appli. Le nom doit faire
au plus 48 caractères (`A-Z`, `a-z`, `0-9`, `.`, `_`, `-`) et finir par `.nwa`.

Statuts : 0 OK, 1 demande invalide, 2 nom invalide, 3 stockage plein, 4 fichier trop grand,
5 fichier `.nwa` invalide ou incompatible, 6 plus de place pour une appli, 7 appli introuvable,
8 appli en cours d'utilisation.

Les `.nwa` sont installés comme applis (visibles dans l'accueil). Les autres fichiers envoyés
avec `P` sont enregistrés dans le stockage sous `files/<nom>`.

## Déploiement GitHub Pages

Le dépôt `Craken15/librecalc-site` publie la branche `main` à la racine.
Aller dans **Settings → Pages → Build and deployment** et choisir **Deploy from a branch**,
branche `main`, dossier `/ (root)`.

Licence : GPL-3.0-only.
