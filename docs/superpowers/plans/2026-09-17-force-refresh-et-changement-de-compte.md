# Forçage du rafraîchissement et détection du changement de compte

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Rendre le clic « Forcer l'actualisation » réellement forçant, et faire basculer la barre d'état sur le nouveau compte Claude dès que `~/.claude/.credentials.json` change.

**Architecture:** Deux corrections dans `extension.js`, plus un harnais de test minimal. La première fait descendre un drapeau `force` de la commande jusqu'à `maybeFetch`, qui sait déjà le traiter, et remet à zéro les clés de mémoïsation du rendu. La seconde introduit une identité de compte dérivée des credentials : elle sert à invalider le jeton en mémoire et le snapshot, et à segmenter le fichier de cache disque qui est aujourd'hui partagé entre tous les comptes. Un `fs.watchFile` sur le fichier de credentials déclenche le basculement sans attendre le cycle suivant.

**Tech Stack:** JavaScript CommonJS, API VS Code `^1.75.0`, `node:test` et `node:assert` de la bibliothèque standard, aucune dépendance npm.

**Spec:** Pas de document de spécification séparé. La spécification est l'analyse du défaut menée dans la conversation du 2026-09-17 et reprise dans le contexte de chaque tâche ci-dessous.

## Global Constraints

Ces règles valent pour toutes les tâches.

- Aucune dépendance npm ajoutée. Le dépôt n'a pas de `node_modules`, pas de `package-lock.json`, et cela ne change pas. Les tests utilisent `node:test` et `node:assert`, présents dans Node 24 installé sur le poste.
- `extension.js` reste un fichier CommonJS unique, sans étape de build. Pas de TypeScript, pas de bundler, pas de transpilation.
- Le module `vscode` n'existe pas hors de l'hôte d'extension. Tout test qui charge `extension.js` doit d'abord injecter un faux module `vscode` dans `require.cache`.
- Commentaires et messages de commit en français, comme le reste du dépôt. Le `CHANGELOG.md` est en anglais, comme ses entrées existantes.
- Aucun emoji nulle part : ni dans le code, ni dans le `CHANGELOG.md`, ni dans les messages de commit.
- Aucun jeton, aucun `accessToken` et aucun `refreshToken` ne doit apparaître en clair dans un log, un tooltip, un message d'erreur ou un nom de fichier. L'identité de compte manipulée par ce plan est un hachage tronqué, jamais le jeton.
- `package.json` reste en `"engines": { "vscode": "^1.75.0" }`. `fs.watchFile`, `crypto.createHash` et `os.tmpdir` sont tous disponibles dans le Node embarqué par cette version.
- Versions à poser en fin de plan : `package.json` passe en `0.6.0`, le `CHANGELOG.md` reçoit une section `## 0.6.0 - 2026-09-17`.

---

## File Structure

`extension.js` (331 lignes aujourd'hui) est modifié en place. Le dépôt tient volontairement en un seul fichier source, et les deux corrections touchent des fonctions qui se coordonnent entre elles (`getToken`, `maybeFetch`, `fire`, `render`, `activate`) : les séparer imposerait un module de state partagé pour un gain nul. Le fichier reste sous 400 lignes.

Fichiers créés :

- `test/stub-vscode.js` — faux module `vscode` : `workspace.getConfiguration`, `window.createStatusBarItem`, `window.state`, `commands.registerCommand`, `MarkdownString`, `StatusBarAlignment`. Il enregistre aussi les commandes et les items créés pour que les tests puissent les inspecter.
- `test/load-extension.js` — installe le stub dans `require.cache` sous la clé `vscode`, puis charge `extension.js` neuf à chaque appel en purgeant son entrée de cache. Renvoie les internes exposés par `module.exports.__test`.
- `test/force-refresh.test.js` — couvre la tâche 2.
- `test/account-switch.test.js` — couvre les tâches 3 et 4.

Fichiers modifiés :

- `extension.js` — tâches 2 à 5.
- `package.json` — ajout d'un script `test`, bump de version en tâche 6.
- `CHANGELOG.md` — tâche 6.

---

### Task 1: Harnais de test et exposition des internes

**Contexte :** aucun test n'existe dans le dépôt. `extension.js` fait `require('vscode')` à la ligne 1, ce qui échoue hors de l'hôte d'extension, et n'exporte que `activate` et `deactivate`. Sans un moyen de charger le fichier et d'atteindre ses fonctions internes, aucune des tâches suivantes n'est vérifiable autrement qu'à la main dans VS Code.

**Files:**
- Create: `test/stub-vscode.js`
- Create: `test/load-extension.js`
- Create: `test/smoke.test.js`
- Modify: `extension.js:331` (le `module.exports`)
- Modify: `package.json` (ajout du bloc `scripts`)

**Interfaces:**
- Consumes: rien, première tâche.
- Produces:
  - `require('./test/load-extension.js')` exporte `loadExtension(options)` avec `options = { config, homedir, tmpdir }`, tous optionnels. Renvoie `{ ext, vscode, restore }` où `ext` est le `module.exports` de `extension.js`, `vscode` le stub, et `restore()` une fonction qui purge `require.cache` et rétablit les stubs de `os`.
  - `extension.js` exporte désormais `{ activate, deactivate, __test }` où `__test` donne accès à `{ getToken, maybeFetch, fire, render, csCacheFile, apiCacheFile, state }`. `state` est un objet vivant exposant `mem`, et des accesseurs `getApiSnap()` / `setApiSnap(v)` pour les variables de module qui ne peuvent pas être capturées par référence.
  - Le stub `vscode` expose `vscode.__commands` (objet nom vers callback) et `vscode.__items` (tableau des items de barre d'état créés, chacun avec `text`, `color`, `tooltip`, `command`, `shown`).

- [ ] **Step 1: Écrire le stub vscode**

Créer `test/stub-vscode.js` :

```js
// Faux module vscode pour les tests hors hote d'extension.
const commands = {};
const items = [];
let config = {};
let focused = true;

const configHandlers = [];
const windowStateHandlers = [];

class MarkdownString {
  constructor(value) { this.value = value || ''; this.isTrusted = false; }
  appendMarkdown(v) { this.value += v; return this; }
}

function createStatusBarItem(alignment, priority) {
  const item = {
    alignment, priority, text: '', color: undefined, tooltip: undefined,
    command: undefined, shown: false,
    show() { this.shown = true; }, hide() { this.shown = false; },
    dispose() { }
  };
  items.push(item);
  return item;
}

module.exports = {
  StatusBarAlignment: { Right: 2, Left: 1 },
  MarkdownString,
  workspace: {
    getConfiguration() {
      return { get(key) { return config[key]; } };
    },
    onDidChangeConfiguration(fn) { configHandlers.push(fn); return { dispose() { } }; }
  },
  window: {
    createStatusBarItem,
    get state() { return { focused }; },
    onDidChangeWindowState(fn) { windowStateHandlers.push(fn); return { dispose() { } }; }
  },
  commands: {
    registerCommand(name, fn) { commands[name] = fn; return { dispose() { } }; }
  },
  __commands: commands,
  __items: items,
  __setConfig(c) { config = c || {}; },
  __setFocused(v) { focused = v; },
  __reset() {
    for (const k in commands) delete commands[k];
    items.length = 0;
    config = {};
    focused = true;
    configHandlers.length = 0;
    windowStateHandlers.length = 0;
  }
};
```

- [ ] **Step 2: Écrire le chargeur d'extension**

Créer `test/load-extension.js` :

```js
const path = require('path');
const os = require('os');
const Module = require('module');

const STUB = path.join(__dirname, 'stub-vscode.js');
const EXT = path.join(__dirname, '..', 'extension.js');

// require('vscode') echoue hors de l'hote d'extension : on place le stub dans
// le cache sous cette cle avant de charger extension.js.
function installStub() {
  const stub = require(STUB);
  const m = new Module('vscode', null);
  m.filename = 'vscode';
  m.loaded = true;
  m.exports = stub;
  require.cache['vscode'] = m;
  return stub;
}

function loadExtension(options) {
  const opts = options || {};
  const stub = installStub();
  stub.__reset();
  stub.__setConfig(opts.config);

  const realHomedir = os.homedir;
  const realTmpdir = os.tmpdir;
  if (opts.homedir) os.homedir = function () { return opts.homedir; };
  if (opts.tmpdir) os.tmpdir = function () { return opts.tmpdir; };

  delete require.cache[require.resolve(EXT)];
  const ext = require(EXT);

  return {
    ext,
    vscode: stub,
    restore() {
      os.homedir = realHomedir;
      os.tmpdir = realTmpdir;
      delete require.cache[require.resolve(EXT)];
      delete require.cache['vscode'];
    }
  };
}

module.exports = { loadExtension };
```

- [ ] **Step 3: Écrire le test smoke qui echoue**

Créer `test/smoke.test.js` :

```js
const test = require('node:test');
const assert = require('node:assert');
const { loadExtension } = require('./load-extension.js');

test('extension.js se charge avec le stub vscode et expose ses internes', function () {
  const h = loadExtension({ config: { barWidth: 8 } });
  try {
    assert.strictEqual(typeof h.ext.activate, 'function');
    assert.strictEqual(typeof h.ext.deactivate, 'function');
    assert.ok(h.ext.__test, 'module.exports.__test doit exister');
    assert.strictEqual(typeof h.ext.__test.maybeFetch, 'function');
    assert.strictEqual(typeof h.ext.__test.getToken, 'function');
    assert.strictEqual(typeof h.ext.__test.fire, 'function');
    assert.strictEqual(typeof h.ext.__test.state.getApiSnap, 'function');
  } finally {
    h.restore();
  }
});

test('activate cree six items de barre d etat et enregistre la commande', function () {
  const h = loadExtension({ config: { barWidth: 8, apiFallback: false } });
  try {
    const subs = [];
    h.ext.activate({ subscriptions: subs });
    assert.strictEqual(h.vscode.__items.length, 6);
    assert.strictEqual(typeof h.vscode.__commands['claudeRate.refresh'], 'function');
    h.ext.deactivate();
  } finally {
    h.restore();
  }
});
```

- [ ] **Step 4: Lancer le test et constater l'echec**

Run: `node --test test/`
Expected: FAIL. Le premier test échoue sur `module.exports.__test doit exister`, puisque `extension.js:331` n'exporte que `activate` et `deactivate`.

- [ ] **Step 5: Exposer les internes depuis extension.js**

Remplacer `extension.js:331` :

```js
module.exports = { activate, deactivate };
```

par :

```js
// Surface reservee aux tests : l'hote d'extension n'appelle que activate et
// deactivate, mais les fonctions internes n'ont aucun autre point d'entree.
const __test = {
  getToken,
  maybeFetch,
  fire,
  render,
  csCacheFile,
  state: {
    mem,
    getApiSnap() { return apiSnap; },
    setApiSnap(v) { apiSnap = v; },
    getApiStatus() { return apiStatus; },
    setCooldownUntil(v) { cooldownUntil = v; },
    setLastFetch(v) { lastFetch = v; }
  }
};

module.exports = { activate, deactivate, __test };
```

- [ ] **Step 6: Ajouter le script de test**

Dans `package.json`, insérer juste après la ligne `"main": "./extension.js",` :

```json
	"scripts": {
		"test": "node --test test/"
	},
```

- [ ] **Step 7: Lancer les tests et verifier qu'ils passent**

Run: `npm test`
Expected: PASS, 2 tests.

- [ ] **Step 8: Commiter**

```bash
git add test/ extension.js package.json
git commit -m "Harnais de test node:test avec un stub du module vscode"
```

---

### Task 2: Le clic force reellement un appel reseau

**Contexte :** `activate` enregistre `claudeRate.refresh` en `extension.js:318`. La commande remet `cooldownUntil`, `lastFetch` et `failStreak` à zéro puis appelle `fire()`. Mais `fire()` (ligne 204) passe par `maybeFetchIfStale()` (ligne 198), qui rend `Promise.resolve()` sans rien faire dès que `apiSnap.ts` a moins de `baseIntervalMs`. Aucune requête n'est émise. `maybeFetch(true)` gère déjà correctement le forçage, il saute les gardes des lignes 145, 148 et 153, mais rien ne l'appelle jamais avec `true`. Second verrou : `render()` sort en ligne 301 quand `key === lastDrawKey`, donc même un forçage réussi qui retrouve les mêmes chiffres ne produit aucun signal visible.

**Files:**
- Modify: `extension.js:198-213` (`maybeFetchIfStale`, `fire`)
- Modify: `extension.js:318` (enregistrement de la commande)
- Test: `test/force-refresh.test.js`

**Interfaces:**
- Consumes: `loadExtension` de la tâche 1, et `ext.__test.state` pour poser `apiSnap` et lire les compteurs.
- Produces:
  - `fire(force)` accepte un booléen, `false` par défaut.
  - `maybeFetchIfStale(force)` accepte un booléen et délègue à `maybeFetch(force)`.
  - `forceRedraw()` sans argument, remet `lastDrawKey` et `lastKey` à la chaîne vide.

- [ ] **Step 1: Ecrire les tests qui echouent**

Créer `test/force-refresh.test.js` :

```js
const test = require('node:test');
const assert = require('node:assert');
const { loadExtension } = require('./load-extension.js');

// apiFallback reste actif : c'est justement le chemin reseau qu'on veut voir
// declenche. maybeFetch est remplace par un compteur, aucun appel ne sort.
function withStubbedFetch(config, fn) {
  const h = loadExtension({ config });
  const calls = [];
  const realMaybeFetch = h.ext.__test.maybeFetch;
  h.ext.__test.maybeFetch = function (force) {
    calls.push(force === true);
    return Promise.resolve();
  };
  try { return fn(h, calls); }
  finally { h.ext.__test.maybeFetch = realMaybeFetch; h.restore(); }
}

test('fire(true) atteint maybeFetch meme avec un snapshot frais', async function () {
  await withStubbedFetch({ apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 },
    async function (h, calls) {
      h.ext.__test.state.setApiSnap({ five: { pct: 10, reset: '2h00m' }, seven: null, ts: Date.now() });
      await h.ext.__test.fire(true);
      assert.strictEqual(calls.length, 1, 'un forcage doit appeler maybeFetch');
      assert.strictEqual(calls[0], true, 'maybeFetch doit recevoir force=true');
    });
});

test('fire() sans forcage ne rappelle pas maybeFetch sur un snapshot frais', async function () {
  await withStubbedFetch({ apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 },
    async function (h, calls) {
      h.ext.__test.state.setApiSnap({ five: { pct: 10, reset: '2h00m' }, seven: null, ts: Date.now() });
      await h.ext.__test.fire(false);
      assert.strictEqual(calls.length, 0, 'un cycle normal ne doit rien redemander');
    });
});

test('la commande claudeRate.refresh force le cycle et reautorise le redessin', async function () {
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 } });
  const calls = [];
  h.ext.__test.maybeFetch = function (force) { calls.push(force === true); return Promise.resolve(); };
  try {
    h.ext.activate({ subscriptions: [] });
    calls.length = 0;
    const snap = { five: { pct: 42, reset: '1h00m' }, seven: null, ts: Date.now() };
    h.ext.__test.state.setApiSnap(snap);
    h.ext.__test.render();
    const before = h.vscode.__items[2].text;
    h.vscode.__items[2].text = 'efface';

    await h.vscode.__commands['claudeRate.refresh']();

    assert.strictEqual(calls.length, 1, 'la commande doit declencher un cycle');
    assert.strictEqual(calls[0], true, 'la commande doit forcer');
    assert.strictEqual(h.vscode.__items[2].text, before,
      'le redessin doit etre reautorise malgre des chiffres identiques');
    h.ext.deactivate();
  } finally { h.restore(); }
});
```

- [ ] **Step 2: Lancer les tests et constater l'echec**

Run: `npm test`
Expected: FAIL. Premier test : `calls.length` vaut 0 parce que `maybeFetchIfStale` court-circuite. Troisième test : `h.vscode.__items[2].text` vaut encore `'efface'` parce que `lastDrawKey` bloque le redessin.

- [ ] **Step 3: Faire descendre le drapeau force**

Remplacer `extension.js:198-213` :

```js
function maybeFetchIfStale() {
  if (!apiSnap) return maybeFetch(false);
  if (Date.now() - apiSnap.ts > baseIntervalMs()) return maybeFetch(false);
  return Promise.resolve();
}

async function fire() {
  try {
    if (cfg().get('apiFallback') !== false) {
      await maybeFetchIfStale();
    }
  } finally {
    render();
    scheduleNext();
  }
}
```

par :

```js
function maybeFetchIfStale(force) {
  if (force) return module.exports.__test.maybeFetch(true);
  if (!apiSnap) return module.exports.__test.maybeFetch(false);
  if (Date.now() - apiSnap.ts > baseIntervalMs()) return module.exports.__test.maybeFetch(false);
  return Promise.resolve();
}

async function fire(force) {
  try {
    if (cfg().get('apiFallback') !== false) {
      await maybeFetchIfStale(force === true);
    }
  } finally {
    render();
    scheduleNext();
  }
}
```

Le passage par `module.exports.__test.maybeFetch` est ce qui rend la fonction remplaçable depuis les tests ; un appel direct à `maybeFetch` serait figé à la liaison du module.

- [ ] **Step 4: Rouvrir le redessin sur commande**

Ajouter, juste après la déclaration `let timer, lastKey = '', lastDrawKey = '';` en `extension.js:177` :

```js
// render() memoise son dernier dessin et sort si rien n'a change. Apres un
// forcage demande a la main, il faut redessiner meme a chiffres identiques,
// sinon le clic n'a aucun effet visible et passe pour mort.
function forceRedraw() { lastDrawKey = ''; lastKey = ''; }
```

Puis remplacer `extension.js:318` :

```js
  context.subscriptions.push(vscode.commands.registerCommand('claudeRate.refresh', function () { cooldownUntil = 0; lastFetch = 0; failStreak = 0; fire(); }));
```

par :

```js
  context.subscriptions.push(vscode.commands.registerCommand('claudeRate.refresh', function () {
    cooldownUntil = 0; lastFetch = 0; failStreak = 0;
    forceRedraw();
    return fire(true);
  }));
```

- [ ] **Step 5: Lancer les tests et verifier qu'ils passent**

Run: `npm test`
Expected: PASS, 5 tests.

- [ ] **Step 6: Commiter**

```bash
git add extension.js test/force-refresh.test.js
git commit -m "Le clic Forcer l actualisation declenche vraiment un appel, le drapeau force n allait nulle part"
```

---

### Task 3: Identite de compte, invalidation du jeton et cache disque segmente

**Contexte :** `getToken` (`extension.js:100`) rend `mem.accessToken` tant qu'il reste plus de 60 secondes de validité, sans jamais relire `~/.claude/.credentials.json`. Un jeton OAuth Claude vit plusieurs heures : après un changement de compte, l'extension interroge `/usage` avec le jeton de l'ancien compte et affiche des chiffres justes mais attribués au mauvais compte. Le cache disque aggrave le cas : `API_CACHE` est un chemin fixe (`extension.js:14`), partagé par tous les comptes, donc le snapshot de l'un ressort chez l'autre pendant toute la durée de `apiIntervalSeconds`.

**Files:**
- Modify: `extension.js:14` (constante `API_CACHE`)
- Modify: `extension.js:56-58` (`readCredentials`)
- Modify: `extension.js:87` puis `100-111` (`mem`, `getToken`)
- Modify: `extension.js:140` (`writeApiCache`) et les lectures de `API_CACHE` en `extension.js:147, 158, 170`
- Test: `test/account-switch.test.js`

**Interfaces:**
- Consumes: `loadExtension({ homedir, tmpdir })` de la tâche 1, qui permet de pointer `CRED` et le cache sur un répertoire jetable.
- Produces:
  - `accountKey(oauth)` prend l'objet `claudeAiOauth` et rend une chaîne de 12 caractères hexadécimaux, ou `null` si l'objet est absent ou sans `accessToken`.
  - `apiCacheFile()` sans argument, rend le chemin du cache pour le compte courant, sous la forme `<tmpdir>/claude-ratelimit-api-cache-<clé>.json`, et `<tmpdir>/claude-ratelimit-api-cache.json` quand aucune identité n'est connue.
  - `mem` gagne un champ `account`, chaîne ou `null`.
  - `__test` expose en plus `accountKey`, `apiCacheFile` et `onAccountChanged`.
  - `onAccountChanged(key)` : compare `key` à `mem.account`, et si elle diffère, vide `mem`, met `apiSnap` à `null`, appelle `forceRedraw()` et rend `true`. Rend `false` sinon.

- [ ] **Step 1: Ecrire les tests qui echouent**

Créer `test/account-switch.test.js` :

```js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadExtension } = require('./load-extension.js');

function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crl-test-'));
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  return {
    root,
    home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'),
    writeCreds(token) {
      fs.writeFileSync(path.join(root, 'home', '.claude', '.credentials.json'),
        JSON.stringify({ claudeAiOauth: { accessToken: token, refreshToken: 'r-' + token, expiresAt: Date.now() + 3600000 } }));
    },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

test('accountKey est stable, distinct par compte, et ne contient pas le jeton', function () {
  const h = loadExtension({ config: {} });
  try {
    const a = h.ext.__test.accountKey({ accessToken: 'sk-ant-aaaaaaaaaaaa' });
    const b = h.ext.__test.accountKey({ accessToken: 'sk-ant-bbbbbbbbbbbb' });
    assert.match(a, /^[0-9a-f]{12}$/);
    assert.strictEqual(a, h.ext.__test.accountKey({ accessToken: 'sk-ant-aaaaaaaaaaaa' }));
    assert.notStrictEqual(a, b);
    assert.strictEqual(a.indexOf('aaaaaaaaaaaa'), -1);
    assert.strictEqual(h.ext.__test.accountKey(null), null);
    assert.strictEqual(h.ext.__test.accountKey({}), null);
  } finally { h.restore(); }
});

test('le chemin du cache disque depend du compte', function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    h.ext.__test.state.mem.account = h.ext.__test.accountKey({ accessToken: 'sk-ant-aaaaaaaaaaaa' });
    const first = h.ext.__test.apiCacheFile();
    h.ext.__test.state.mem.account = h.ext.__test.accountKey({ accessToken: 'sk-ant-bbbbbbbbbbbb' });
    const second = h.ext.__test.apiCacheFile();
    assert.notStrictEqual(first, second, 'deux comptes ne doivent pas partager un fichier de cache');
    assert.ok(first.startsWith(box.tmp));
  } finally { h.restore(); box.cleanup(); }
});

test('getToken relit les credentials et abandonne le jeton de l ancien compte', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    const t1 = await h.ext.__test.getToken();
    assert.strictEqual(t1, 'sk-ant-aaaaaaaaaaaa');

    h.ext.__test.state.setApiSnap({ five: { pct: 77, reset: '1h00m' }, seven: null, ts: Date.now() });
    box.writeCreds('sk-ant-bbbbbbbbbbbb');

    const t2 = await h.ext.__test.getToken();
    assert.strictEqual(t2, 'sk-ant-bbbbbbbbbbbb',
      'le jeton en memoire ne doit pas survivre au changement de compte');
    assert.strictEqual(h.ext.__test.state.getApiSnap(), null,
      'le snapshot de l ancien compte doit etre jete');
  } finally { h.restore(); box.cleanup(); }
});

test('onAccountChanged ne fait rien quand le compte est le meme', function () {
  const h = loadExtension({ config: {} });
  try {
    h.ext.__test.state.mem.account = 'abcabcabcabc';
    h.ext.__test.state.setApiSnap({ five: null, seven: null, ts: 1 });
    assert.strictEqual(h.ext.__test.onAccountChanged('abcabcabcabc'), false);
    assert.notStrictEqual(h.ext.__test.state.getApiSnap(), null);
    assert.strictEqual(h.ext.__test.onAccountChanged('defdefdefdef'), true);
    assert.strictEqual(h.ext.__test.state.getApiSnap(), null);
  } finally { h.restore(); }
});
```

- [ ] **Step 2: Lancer les tests et constater l'echec**

Run: `npm test`
Expected: FAIL. `h.ext.__test.accountKey is not a function`, puis `apiCacheFile is not a function`, puis le troisième test rend `sk-ant-aaaaaaaaaaaa` au second appel.

- [ ] **Step 3: Ajouter accountKey et le cache par compte**

Ajouter `crypto` aux imports en tête de `extension.js`, après la ligne `const cp = require('child_process');` :

```js
const crypto = require('crypto');
```

Remplacer `extension.js:14` :

```js
const API_CACHE = path.join(os.tmpdir(), 'claude-ratelimit-api-cache.json');
```

par :

```js
const API_CACHE_PREFIX = 'claude-ratelimit-api-cache';

// Le cache disque etait un chemin unique, donc partage par tous les comptes :
// apres un changement de compte, le snapshot du precedent ressortait pendant
// tout un intervalle. La cle est un hachage tronque, jamais le jeton lui-meme.
function accountKey(oauth) {
  if (!oauth || !oauth.accessToken) return null;
  return crypto.createHash('sha256').update(String(oauth.accessToken)).digest('hex').slice(0, 12);
}

function apiCacheFile() {
  const k = mem.account;
  return path.join(os.tmpdir(), API_CACHE_PREFIX + (k ? '-' + k : '') + '.json');
}
```

`apiCacheFile` lit `mem`, déclaré plus bas en `extension.js:87`. Déplacer la déclaration de `mem` juste au-dessus de `accountKey` et la compléter :

```js
const mem = { accessToken: null, expiresAt: 0, account: null };
```

Supprimer l'ancienne ligne 87 devenue doublon.

- [ ] **Step 4: Remplacer les usages de API_CACHE**

Quatre emplacements manipulent le chemin fixe. `writeApiCache` (`extension.js:140`) devient :

```js
function writeApiCache(o) { try { fs.writeFileSync(apiCacheFile(), JSON.stringify(o)); } catch (_) { } }
```

Dans `maybeFetch`, la ligne `const disk = readJson(API_CACHE);` devient :

```js
  const disk = readJson(apiCacheFile());
```

Vérifier qu'il ne reste plus aucune occurrence de `API_CACHE` seule :

Run: `grep -n "API_CACHE\b" extension.js`
Expected: aucune ligne, seul `API_CACHE_PREFIX` subsiste.

- [ ] **Step 5: Ajouter onAccountChanged**

L'ajouter juste après la fonction `forceRedraw` introduite en tâche 2, pour que `forceRedraw` soit déjà déclarée :

```js
// Un jeton OAuth Claude vit plusieurs heures. Sans cette comparaison, changer
// de compte laissait l'extension interroger /usage avec l'ancien jeton et
// afficher des chiffres justes mais attribues au mauvais compte.
function onAccountChanged(key) {
  if (key === mem.account) return false;
  mem.account = key;
  mem.accessToken = null;
  mem.expiresAt = 0;
  apiSnap = null;
  forceRedraw();
  return true;
}
```

`forceRedraw` et `onAccountChanged` doivent être déclarées avant `getToken` dans l'ordre d'exécution du module. Les déclarations de fonction étant hissées, leur position dans le fichier est libre ; les garder groupées après `let timer, lastKey = '', lastDrawKey = '';` reste le plus lisible.

- [ ] **Step 6: Faire relire les credentials a getToken**

Remplacer `extension.js:100-111` (le corps de `getToken`) par :

```js
async function getToken() {
  const j = await readCredentials();
  const o = j && j.claudeAiOauth;
  // Relire avant de servir le cache memoire : c'est la seule facon de voir un
  // changement de compte, le jeton precedent restant valide des heures.
  onAccountChanged(accountKey(o));
  if (mem.accessToken && Date.now() < mem.expiresAt - 60000) return mem.accessToken;
  if (!o || !o.accessToken) return null;
  if (Date.now() < o.expiresAt - 60000) { mem.accessToken = o.accessToken; mem.expiresAt = o.expiresAt; return o.accessToken; }
  if (o.refreshToken) {
    try { const nt = await refreshToken(o.refreshToken); mem.accessToken = nt.accessToken; mem.expiresAt = nt.expiresAt; return nt.accessToken; }
    catch (_) { return null; }
  }
  return null;
}
```

La lecture du fichier repasse à chaque cycle, ce qui annule l'optimisation introduite en 0.4.0. C'est un `readFileSync` sur un fichier de quelques centaines d'octets une fois toutes les 180 secondes par défaut : le coût est négligeable devant la requête HTTP qui suit. Sur macOS en revanche, `readCredentials` retombe sur `security find-generic-password`, qui lance un processus. Tâche 5 traite ce cas.

- [ ] **Step 7: Exposer les nouvelles fonctions aux tests**

Dans le bloc `__test` de `extension.js`, ajouter `accountKey`, `apiCacheFile` et `onAccountChanged` :

```js
const __test = {
  getToken,
  maybeFetch,
  fire,
  render,
  csCacheFile,
  accountKey,
  apiCacheFile,
  onAccountChanged,
  state: {
    mem,
    getApiSnap() { return apiSnap; },
    setApiSnap(v) { apiSnap = v; },
    getApiStatus() { return apiStatus; },
    setCooldownUntil(v) { cooldownUntil = v; },
    setLastFetch(v) { lastFetch = v; }
  }
};
```

- [ ] **Step 8: Lancer les tests et verifier qu'ils passent**

Run: `npm test`
Expected: PASS, 9 tests.

- [ ] **Step 9: Commiter**

```bash
git add extension.js test/account-switch.test.js
git commit -m "Detecter le changement de compte : jeton memoire invalide et cache disque separe par compte"
```

---

### Task 4: Basculement immediat sur changement du fichier de credentials

**Contexte :** la tâche 3 fait basculer la barre au cycle suivant, soit jusqu'à `apiIntervalSeconds` plus le jitter, 205 secondes par défaut. La demande est que la barre s'actualise directement. Il faut donc observer `~/.claude/.credentials.json`. `fs.watch` est peu fiable sur Windows pour un fichier réécrit de façon atomique, ce que fait Claude Code : le descripteur suit l'ancien inœud et l'événement se perd. `fs.watchFile` interroge périodiquement et survit au remplacement du fichier.

**Files:**
- Modify: `extension.js` (`activate`, plus une paire `watchCredentials` / `unwatchCredentials`)
- Test: `test/account-switch.test.js` (ajout d'un test)

**Interfaces:**
- Consumes: `onAccountChanged`, `forceRedraw` et `fire(force)` des tâches 2 et 3.
- Produces:
  - `watchCredentials()` sans argument, installe la surveillance, idempotente.
  - `unwatchCredentials()` sans argument, la retire.
  - `__test` expose en plus `watchCredentials`, `unwatchCredentials` et `credentialsChanged()`, le corps du gestionnaire, appelable directement pour ne pas dépendre du délai de scrutation dans les tests.

- [ ] **Step 1: Ecrire le test qui echoue**

Ajouter à la fin de `test/account-switch.test.js` :

```js
test('un changement du fichier de credentials declenche un cycle force', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.maybeFetch = function (force) { calls.push(force === true); return Promise.resolve(); };
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    h.ext.__test.state.setApiSnap({ five: { pct: 12, reset: '3h00m' }, seven: null, ts: Date.now() });
    calls.length = 0;

    box.writeCreds('sk-ant-bbbbbbbbbbbb');
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(h.ext.__test.state.mem.accessToken, null,
      'le jeton en memoire doit avoir ete jete');
    assert.strictEqual(calls.length, 1, 'le changement doit declencher un cycle');
    assert.strictEqual(calls[0], true, 'ce cycle doit etre force');
    h.ext.deactivate();
  } finally { h.restore(); box.cleanup(); }
});

test('un fichier reecrit sans changer de compte ne declenche aucun cycle', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.maybeFetch = function (force) { calls.push(force === true); return Promise.resolve(); };
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    calls.length = 0;

    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(calls.length, 0, 'un rafraichissement de jeton du meme compte ne doit rien relancer');
    h.ext.deactivate();
  } finally { h.restore(); box.cleanup(); }
});
```

- [ ] **Step 2: Lancer les tests et constater l'echec**

Run: `npm test`
Expected: FAIL, `h.ext.__test.credentialsChanged is not a function`.

- [ ] **Step 3: Ecrire le gestionnaire et la surveillance**

Ajouter dans `extension.js`, après `onAccountChanged` :

```js
let watching = false;

async function credentialsChanged() {
  const j = await readCredentials();
  const o = j && j.claudeAiOauth;
  if (!onAccountChanged(accountKey(o))) return;
  cooldownUntil = 0;
  lastFetch = 0;
  failStreak = 0;
  await fire(true);
}

// fs.watch perd l'evenement quand le fichier est remplace de facon atomique,
// ce que fait Claude Code a chaque ecriture, et le descripteur suit alors
// l'ancien fichier. fs.watchFile scrute et survit au remplacement.
function watchCredentials() {
  if (watching) return;
  watching = true;
  fs.watchFile(CRED, { interval: 2000 }, function (cur, prev) {
    if (cur.mtimeMs === prev.mtimeMs && cur.size === prev.size) return;
    credentialsChanged();
  });
}

function unwatchCredentials() {
  if (!watching) return;
  watching = false;
  fs.unwatchFile(CRED);
}
```

- [ ] **Step 4: Brancher la surveillance sur le cycle de vie**

Dans `activate`, remplacer la ligne `context.subscriptions.push({ dispose: function () { clearTimeout(timer); } });` par :

```js
  watchCredentials();
  context.subscriptions.push({ dispose: function () { clearTimeout(timer); unwatchCredentials(); } });
```

Et dans `deactivate` :

```js
function deactivate() { clearTimeout(timer); unwatchCredentials(); }
```

- [ ] **Step 5: Exposer les fonctions aux tests**

Ajouter `watchCredentials`, `unwatchCredentials` et `credentialsChanged` au bloc `__test`, à la suite de `onAccountChanged`.

- [ ] **Step 6: Lancer les tests et verifier qu'ils passent**

Run: `npm test`
Expected: PASS, 11 tests.

- [ ] **Step 7: Verifier a la main dans VS Code**

Ouvrir le dossier dans VS Code, `F5` pour lancer l'hôte de développement d'extension. Relever le pourcentage affiché sur la ligne `5h`. Dans un terminal, lancer `claude` et basculer de compte (`/login`), ce qui réécrit `~/.claude/.credentials.json`. Revenir à la fenêtre : la barre doit afficher les chiffres du nouveau compte en moins de dix secondes, sans clic.
Expected: les deux lignes changent de valeur seules.

- [ ] **Step 8: Commiter**

```bash
git add extension.js test/account-switch.test.js
git commit -m "Surveiller .credentials.json pour basculer de compte sans attendre le cycle suivant"
```

---

### Task 5: Limiter le cout de la relecture sur macOS

**Contexte :** la tâche 3 fait relire les credentials à chaque `getToken`. Sur Windows et Linux c'est un `readFileSync` sur un petit fichier. Sur macOS, `readCredentials` (`extension.js:56`) retombe sur `readKeychain`, qui lance `security find-generic-password` jusqu'à deux fois, chaque appel pouvant coûter jusqu'à cinq secondes de délai d'attente. Passer par là toutes les 180 secondes, et à chaque notification du surveillant, est disproportionné. Le fichier reste lu systématiquement ; seul le repli trousseau est mis en cache pour la durée de l'intervalle.

**Files:**
- Modify: `extension.js:56-58` (`readCredentials`)
- Test: `test/account-switch.test.js` (ajout d'un test)

**Interfaces:**
- Consumes: `readJson`, `readKeychain`, `CRED`.
- Produces: `readCredentials(force)` accepte un booléen. Le contenu du fichier prime toujours ; le résultat du trousseau est mémoïsé pendant 60 secondes et relu immédiatement si `force` vaut `true`.

- [ ] **Step 1: Ecrire le test qui echoue**

Ajouter à la fin de `test/account-switch.test.js` :

```js
test('le fichier de credentials prime toujours sur le cache trousseau', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    const first = await h.ext.__test.readCredentials();
    assert.strictEqual(first.claudeAiOauth.accessToken, 'sk-ant-aaaaaaaaaaaa');

    box.writeCreds('sk-ant-bbbbbbbbbbbb');
    const second = await h.ext.__test.readCredentials();
    assert.strictEqual(second.claudeAiOauth.accessToken, 'sk-ant-bbbbbbbbbbbb',
      'aucune mise en cache ne doit masquer une reecriture du fichier');
  } finally { h.restore(); box.cleanup(); }
});
```

- [ ] **Step 2: Lancer le test et constater l'echec**

Run: `npm test`
Expected: FAIL, `h.ext.__test.readCredentials is not a function`.

- [ ] **Step 3: Memoiser le seul repli trousseau**

Remplacer `extension.js:56-58` :

```js
async function readCredentials() {
  return readJson(CRED) || await readKeychain();
}
```

par :

```js
const keychainMem = { value: null, ts: 0 };
const KEYCHAIN_TTL = 60000;

// Le fichier est relu a chaque fois, c'est quelques centaines d'octets. Le
// repli trousseau lance un processus externe avec un delai d'attente de cinq
// secondes : lui seul est memoise.
async function readCredentials(force) {
  const fromFile = readJson(CRED);
  if (fromFile) return fromFile;
  const now = Date.now();
  if (!force && keychainMem.value && now - keychainMem.ts < KEYCHAIN_TTL) return keychainMem.value;
  const k = await readKeychain();
  keychainMem.value = k;
  keychainMem.ts = now;
  return k;
}
```

Dans `credentialsChanged` (tâche 4), passer `true` : `const j = await readCredentials(true);`. Un changement de fichier signalé justifie de resonder le trousseau sans attendre.

- [ ] **Step 4: Exposer readCredentials aux tests**

Ajouter `readCredentials` au bloc `__test`.

- [ ] **Step 5: Lancer les tests et verifier qu'ils passent**

Run: `npm test`
Expected: PASS, 12 tests.

- [ ] **Step 6: Commiter**

```bash
git add extension.js test/account-switch.test.js
git commit -m "Ne memoiser que le repli trousseau, le fichier de credentials se relit a chaque cycle"
```

---

### Task 6: Espace d'alignement, changelog et version

**Contexte :** `extension.js:228-231` documente un `U+2007 FIGURE SPACE` destiné à garder une largeur d'item constante quand `9%` devient `100%`. La constante `PAD` contient une espace ordinaire `U+0020`, plus étroite qu'un chiffre dans la plupart des polices de barre d'état : l'alignement annoncé ne tient pas. Défaut sans rapport avec le reste du plan, corrigé ici parce qu'il touche le même fichier et qu'aucune autre tâche ne le ferait.

**Files:**
- Modify: `extension.js:231` (constante `PAD`)
- Modify: `extension.js` (bloc `__test`)
- Modify: `package.json` (champ `version`)
- Modify: `CHANGELOG.md`
- Test: `test/smoke.test.js` (ajout d'un test)

**Interfaces:**
- Consumes: le bloc `__test` de la tâche 1.
- Produces: `__test.PAD`, la constante de remplissage, exposée pour être vérifiable depuis un test.

- [ ] **Step 1: Ecrire le test qui echoue**

Ajouter à la fin de `test/smoke.test.js` :

```js
test('PAD est bien un U+2007 FIGURE SPACE, comme son commentaire l annonce', function () {
  const h = loadExtension({ config: {} });
  try {
    assert.strictEqual(h.ext.__test.PAD.length, 1);
    assert.strictEqual(h.ext.__test.PAD.codePointAt(0), 0x2007,
      'PAD doit avoir la chasse d un chiffre, sinon les items se decalent');
  } finally { h.restore(); }
});
```

- [ ] **Step 2: Lancer le test et constater l'echec**

Run: `npm test`
Expected: FAIL, reçu `32` (`U+0020`) au lieu de `8199` (`U+2007`).

- [ ] **Step 3: Corriger la constante**

Remplacer `extension.js:231` par une forme échappée, `const PAD = '\u2007';`. Le caractère collé tel quel entre quotes est invisible à la relecture et se fait retransformer en espace ordinaire par un éditeur ou un copier-coller ; l'échappement tient dans le temps. Puis ajouter `PAD` au bloc `__test`, à la suite de `readCredentials`.

- [ ] **Step 4: Lancer tous les tests**

Run: `npm test`
Expected: PASS, 13 tests.

- [ ] **Step 5: Poser la version**

Dans `package.json`, remplacer `"version": "0.5.0",` par `"version": "0.6.0",`.

- [ ] **Step 6: Ecrire l'entree de changelog**

Insérer en haut de `CHANGELOG.md`, juste sous la ligne `# Changelog`, en gardant l'anglais des entrées existantes :

```markdown

## 0.6.0 - 2026-09-17

- Fixed: clicking a segment to force a refresh did nothing beyond redrawing. The command reset the cooldown and called the refresh cycle, but the cycle went through a staleness check that swallowed the request whenever the current reading was younger than the poll interval, so no request ever left. The force flag now travels all the way down, and the render memoisation is reset so an identical reading still repaints.
- Fixed: switching Claude accounts left the bars showing the previous account. An OAuth token lives for hours and the extension kept serving the one it held in memory without ever re-reading `~/.claude/.credentials.json`. Credentials are read on every cycle now, and a changed account drops the in-memory token and the stored reading.
- Fixed: the on-disk cache was a single path shared by every account, so one account's reading resurfaced under another for the length of a poll interval. The filename now carries a truncated hash of the account.
- Added: `~/.claude/.credentials.json` is watched, so an account switch shows up within a couple of seconds instead of waiting for the next cycle. Polling rather than `fs.watch`, which loses the event when the file is replaced atomically.
- Changed: on macOS only the keychain fallback is memoised, for a minute. It spawns `security` with a five-second timeout, and re-reading credentials every cycle would otherwise pay that price.
- Fixed: the padding character was a plain space while the comment claimed a figure space, so readings never lined up as intended.
```

- [ ] **Step 7: Verifier l'emballage**

Run: `npx --yes @vscode/vsce package --out /tmp/claude-ratelimit-statusbar-0.6.0.vsix`
Expected: le paquet se construit. S'il embarque le dossier `test/` et `docs/`, ajouter un `.vscodeignore` à la racine avec :

```
test/**
docs/**
.git/**
```

puis relancer la commande.

- [ ] **Step 8: Commiter**

```bash
git add extension.js package.json CHANGELOG.md test/smoke.test.js
git commit -m "PAD en figure space, changelog et version 0.6.0"
```

---

## Verification finale

- [ ] `npm test` passe, 13 tests.
- [ ] `grep -n "API_CACHE\b" extension.js` ne rend rien.
- [ ] `git log --oneline -6` montre six commits, un par tâche.
- [ ] Dans l'hôte de développement (`F5`) : cliquer un segment change l'heure de prochaine actualisation dans l'infobulle et le trait se redessine.
- [ ] Toujours dans l'hôte : un `/login` vers un autre compte dans un terminal fait changer les deux lignes en quelques secondes, sans clic.
