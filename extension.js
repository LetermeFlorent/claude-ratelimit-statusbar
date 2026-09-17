const vscode = require('vscode');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');
const crypto = require('crypto');

const FULL = '$(cs-bar-full)';
const EMPTY = '$(cs-bar-empty)';
const GRAY = '#8a8a8a';
const CRED = path.join(os.homedir(), '.claude', '.credentials.json');
const USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';
const TOKEN_URL = 'https://console.anthropic.com/v1/oauth/token';
const API_MIN_INTERVAL = 55000;
const API_CACHE_PREFIX = 'claude-ratelimit-api-cache';

const mem = { accessToken: null, expiresAt: 0, account: null };

// Champs qui identifient le compte et ne bougent pas quand le jeton tourne.
// L'ordre compte : le premier present gagne. Les noms varient selon la version
// de Claude Code, d'ou la liste plutot qu'un champ unique.
const STABLE_ID_FIELDS = ['organizationUuid', 'accountUuid', 'account_uuid', 'accountId', 'emailAddress', 'email'];

function stableId(cred) {
  const sources = [cred, cred.claudeAiOauth, cred.account, cred.claudeAiOauth && cred.claudeAiOauth.account];
  for (const s of sources) {
    if (!s || typeof s !== 'object') continue;
    for (const f of STABLE_ID_FIELDS) {
      const v = s[f];
      if (v && typeof v === 'string') return f + ':' + v;
    }
  }
  return null;
}

// Le cache disque etait un chemin unique, donc partage par tous les comptes :
// apres un changement de compte, le snapshot du precedent ressortait pendant
// tout un intervalle. La cle est un hachage tronque, jamais la valeur en clair.
//
// Hacher l'accessToken serait faux : il tourne toutes les quelques heures pour
// le MEME compte, et chaque rotation passerait alors pour un changement de
// compte (barre en "--", backoff 429 abandonne, fichier de cache orphelin de
// plus dans tmp). On prend donc un identifiant stable des credentials, et on ne
// retombe sur le jeton que si aucun n'est present.
function accountKey(cred) {
  if (!cred || typeof cred !== 'object') return null;
  const id = stableId(cred);
  if (id) return crypto.createHash('sha256').update(id).digest('hex').slice(0, 12);
  const oauth = cred.claudeAiOauth || cred;
  if (!oauth || !oauth.accessToken) return null;
  return crypto.createHash('sha256').update(String(oauth.accessToken)).digest('hex').slice(0, 12);
}

function apiCacheFile() {
  const k = mem.account;
  return path.join(os.tmpdir(), API_CACHE_PREFIX + (k ? '-' + k : '') + '.json');
}

function cfg() { return vscode.workspace.getConfiguration('claudeRate'); }

function csCacheFile() {
  const custom = cfg().get('cachePath');
  if (custom && String(custom).trim()) return String(custom).trim();
  return path.join(os.tmpdir(), 'cs-rate-cache.json');
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^﻿/, '')); }
  catch (_) { return null; }
}

// Sur macOS, Claude Code range ses jetons dans le trousseau plutot que dans
// .credentials.json, qui peut donc etre absent alors que la session est valide.
const KEYCHAIN_SERVICES = ['Claude Code-credentials', 'Claude Code'];

function readKeychain() {
  if (os.platform() !== 'darwin') return Promise.resolve(null);
  return new Promise(function (resolve) {
    let i = 0;
    const next = function () {
      if (i >= KEYCHAIN_SERVICES.length) { resolve(null); return; }
      const service = KEYCHAIN_SERVICES[i++];
      cp.execFile('security', ['find-generic-password', '-w', '-s', service],
        { encoding: 'utf8', timeout: 5000 },
        function (err, stdout) {
          if (!err) {
            try {
              const j = JSON.parse(String(stdout).trim());
              if (j && j.claudeAiOauth) { resolve(j); return; }
            } catch (_) { /* entree presente mais illisible, on tente la suivante */ }
          }
          next();
        });
    };
    next();
  });
}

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

function colorFor(pct) {
  const p = Number(pct) || 0;
  if (p >= 90) return '#f14c4c';
  if (p >= 75) return '#e59b45';
  if (p >= 50) return '#e5c452';
  return '#57c85a';
}

function fmtDur(iso) {
  const t = Date.parse(iso);
  if (isNaN(t)) return '';
  let s = Math.max(0, Math.round((t - Date.now()) / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60);
  if (d > 0) return d + 'd' + String(h).padStart(2, '0') + 'h';
  return h + 'h' + String(m).padStart(2, '0') + 'm';
}

function csSnapshot() {
  const c = readJson(csCacheFile());
  if (!c || !c.data || !c.data.rate_limits) return null;
  const rl = c.data.rate_limits;
  const mk = function (x) { return x ? { pct: x.used_percentage, reset: x.reset_time || '' } : null; };
  return { five: mk(rl.five_hour), seven: mk(rl.seven_day), ts: c.ts || 0 };
}

const NET_TIMEOUT = 8000;

// Node ne pose aucune limite de duree sur fetch : face a un serveur qui accepte
// la connexion puis ne repond plus, undici garde la main plusieurs minutes.
// Pendant ce temps le verrou fetching reste arme et chaque clic de forcage part
// dans pendingForce sans que rien ne bouge a l'ecran.
//
// AbortController et non AbortSignal.timeout, absent du Node 16 qu'embarquent
// les VS Code que le champ engines annonce encore.
function fetchWithTimeout(url, opts) {
  const ac = new AbortController();
  const t = setTimeout(function () { ac.abort(); }, NET_TIMEOUT);
  return fetch(url, Object.assign({}, opts || {}, { signal: ac.signal }))
    .finally(function () { clearTimeout(t); });
}

async function refreshToken(refresh) {
  const r = await fetchWithTimeout(TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: refresh, grant_type: 'refresh_token' })
  });
  if (r.status !== 200) throw new Error('refresh ' + r.status);
  const d = await r.json();
  return { accessToken: d.access_token, expiresAt: Date.now() + d.expires_in * 1000 };
}

async function getToken() {
  const j = await readCredentials();
  const o = j && j.claudeAiOauth;
  // Relire avant de servir le cache memoire : c'est la seule facon de voir un
  // changement de compte, le jeton precedent restant valide des heures.
  onAccountChanged(accountKey(j));
  if (mem.accessToken && Date.now() < mem.expiresAt - 60000) return mem.accessToken;
  if (!o || !o.accessToken) return null;
  if (Date.now() < o.expiresAt - 60000) { mem.accessToken = o.accessToken; mem.expiresAt = o.expiresAt; return o.accessToken; }
  if (o.refreshToken) {
    try { const nt = await refreshToken(o.refreshToken); mem.accessToken = nt.accessToken; mem.expiresAt = nt.expiresAt; return nt.accessToken; }
    catch (_) { return await tokenFromFile(o); }
  }
  return null;
}

// Chaque fenetre VS Code a son propre hote d'extension et aucune ne reecrit
// .credentials.json. A l'expiration, toutes echangent donc le meme
// refresh_token et un serveur qui fait tourner ses jetons n'en honore qu'un :
// les autres tombaient en "Pas de credentials Claude" jusqu'au prochain passage
// du CLI. Le CLI, lui, met le fichier a jour ; le relire rattrape le jeton du
// gagnant, quel qu'il soit.
async function tokenFromFile(previous) {
  const j = await readCredentials(true);
  const o = j && j.claudeAiOauth;
  if (!o || !o.accessToken || o.accessToken === previous.accessToken) return null;
  if (Date.now() >= o.expiresAt - 60000) return null;
  mem.accessToken = o.accessToken;
  mem.expiresAt = o.expiresAt;
  return o.accessToken;
}

// Les en-tetes passent par l'entree standard, pas par argv : la ligne de
// commande d'un processus est lisible par n'importe quel programme de la
// session, et le jeton OAuth y restait en clair le temps de l'appel.
// curl lit un en-tete par ligne depuis -H @- depuis la 7.55, que Windows 10
// embarque.
function curlGet(url, headers) {
  const lines = [];
  for (const k in headers) { lines.push(k + ': ' + headers[k]); }
  return new Promise(function (resolve) {
    const done = function (stdout) {
      const out = stdout || '';
      const i = out.lastIndexOf('__H:');
      resolve({ status: i >= 0 ? parseInt(out.slice(i + 4), 10) : 0, body: i >= 0 ? out.slice(0, i) : out });
    };
    let child;
    try {
      child = cp.execFile('curl', ['-s', '-w', '\n__H:%{http_code}', '-H', '@-', url],
        { encoding: 'utf8', timeout: NET_TIMEOUT },
        function (_e, stdout) { done(stdout); });
    } catch (_) { done(''); return; }
    if (!child.stdin) { done(''); return; }
    child.stdin.on('error', function () { /* curl absent, ou sorti avant d'avoir lu */ });
    child.stdin.end(lines.join('\n') + '\n');
  });
}

async function callUsage(token) {
  const headers = { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' };
  // fetch global n'arrive qu'avec Node 18. Sur le Node 16 des VS Code couverts
  // par le champ engines, l'appel jetait une ReferenceError a chaque cycle
  // avant de tomber sur le repli.
  if (typeof fetch !== 'function') return curlGet(USAGE_URL, headers);
  try {
    const r = await fetchWithTimeout(USAGE_URL, { headers });
    const body = await r.text();
    if (r.status === 403 && body.indexOf('Request not allowed') >= 0) return curlGet(USAGE_URL, headers);
    return { status: r.status, body };
  } catch (_) { return curlGet(USAGE_URL, headers); }
}

// Meme raison que fetcher : la production garde son propre lien vers
// callUsage, les tests le remplacent sans passer par module.exports.
let usageCaller = callUsage;

let apiSnap = null;
let apiStatus = { state: 'init', code: 0, msg: '' };
let cooldownUntil = 0, lastFetch = 0, fetching = false, failStreak = 0;
// Un 429 vient du serveur : le clic de forcage n'a pas le droit de le jeter,
// contrairement au delai que l'extension s'impose elle-meme.
let cooldownIs429 = false;
let lastForce = 0, pendingForce = false;
const FORCE_MIN_INTERVAL = 8000;

// Pose par deactivate et par le dispose de la subscription. Un fire en vol dure
// jusqu'a huit secondes avec le repli curl : sans ce drapeau il rearme son
// timer apres la desactivation et l'extension sonde /usage indefiniment, en
// ecrivant dans des items deja liberes.
let disposed = false;

// writeFileSync tronque puis reecrit. Une autre fenetre qui lit pendant ce
// creux obtient un fichier vide, ne voit donc pas le verrou fetchingUntil et
// part taper /usage a son tour : exactement ce que le verrou devait empecher,
// avec un 429 sur le compte de l'utilisateur au bout. Le rename remplace le
// fichier d'un bloc, sur NTFS comme sur ext4.
function writeApiCache(o) {
  const dest = apiCacheFile();
  const tmp = dest + '.' + process.pid + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(o));
    fs.renameSync(tmp, dest);
  } catch (_) {
    try { fs.unlinkSync(tmp); } catch (_) { }
  }
}

// Un 500, un DNS mort ou une coupure reseau ne declenchaient aucun recul :
// seul le 429 comptait, et l'extension retapait toutes les 180 s sans fin. Le
// recul est marque comme interne, donc un clic de forcage le jette, a la
// difference de celui qu'impose le serveur.
function backoffLocal() {
  failStreak++;
  cooldownUntil = Date.now() + Math.min(300000, 30000 * Math.pow(2, failStreak - 1));
  cooldownIs429 = false;
}

// Cache herite de la 0.5.0, sans suffixe de compte : il peut contenir les
// chiffres d'un autre compte et plus personne ne l'ecrit.
let legacyPurged = false;

function purgeLegacyCache() {
  if (legacyPurged || !mem.account) return;
  legacyPurged = true;
  try { fs.unlinkSync(path.join(os.tmpdir(), API_CACHE_PREFIX + '.json')); } catch (_) { }
}

// apiCacheFile() depend de mem.account, que seul un passage par les credentials
// renseigne. Au demarrage il vaut null, donc sans cette resolution le premier
// cycle lisait le fichier sans suffixe avant meme d'atteindre getToken.
async function resolveAccount() {
  const j = await readCredentials();
  onAccountChanged(accountKey(j));
  purgeLegacyCache();
}

async function maybeFetch(force, replay) {
  if (disposed) return;
  const now = Date.now();
  // Le backoff 429 tient meme sur un rejeu : c'est le serveur qui l'impose.
  if (force && cooldownIs429 && now < cooldownUntil) return;
  // Un clic pendant un appel en vol ne doit pas se perdre : il est rejoue dans
  // le finally plutot que d'echouer en silence.
  if (fetching) { if (force) pendingForce = true; return; }
  if (force && !replay && now - lastForce < FORCE_MIN_INTERVAL) return;
  if (!force && (now < cooldownUntil || now - lastFetch < API_MIN_INTERVAL)) return;
  fetching = true;
  if (force) lastForce = now;
  try {
    await resolveAccount();
    if (disposed) return;
    const iv = Math.max(30, Number(cfg().get('apiIntervalSeconds')) || 180) * 1000;
    const disk = readJson(apiCacheFile());
    if (!force && disk && disk.ts && now - disk.ts < iv) {
      apiSnap = { five: disk.five, seven: disk.seven, ts: disk.ts };
      apiStatus = { state: 'ok', code: 200, msg: '' };
      return;
    }
    if (!force && disk && disk.fetchingUntil && disk.fetchingUntil > now) {
      if (disk.ts) apiSnap = { five: disk.five, seven: disk.seven, ts: disk.ts };
      return;
    }
    lastFetch = now;
    writeApiCache(Object.assign({}, disk || {}, { fetchingUntil: now + 8000 }));
    const tok = await getToken();
    if (!tok) { apiStatus = { state: 'nocreds', code: 0, msg: CRED }; render(); return; }
    const r = await usageCaller(tok);
    if (r.status === 429) { failStreak++; const back = Math.min(600000, 60000 * Math.pow(2, failStreak - 1)) + Math.floor(Math.random() * failStreak * 5000); cooldownUntil = Date.now() + back; cooldownIs429 = true; apiStatus = { state: 'cooldown', code: 429, msg: 'retry ' + Math.round(back / 1000) + 's' }; render(); return; }
    if (r.status !== 200) { backoffLocal(); apiStatus = { state: 'http', code: r.status, msg: (r.body || '').slice(0, 120) }; render(); return; }
    const d = JSON.parse(r.body);
    const mk = function (x) { return x ? { pct: Math.round(x.utilization), reset: fmtDur(x.resets_at) } : null; };
    failStreak = 0;
    cooldownIs429 = false;
    apiSnap = { five: mk(d.five_hour), seven: mk(d.seven_day), ts: Date.now() };
    apiStatus = { state: 'ok', code: 200, msg: '' };
    writeApiCache({ five: apiSnap.five, seven: apiSnap.seven, ts: apiSnap.ts, fetchingUntil: 0 });
    render();
  } catch (e) { backoffLocal(); apiStatus = { state: 'err', code: 0, msg: String((e && e.message) || e) }; render(); }
  finally {
    fetching = false;
    if (pendingForce && !disposed) { pendingForce = false; await maybeFetch(true, true); }
  }
}

const it = {};
let timer, lastKey = '', lastDrawKey = '';

// render() memoise son dernier dessin et sort si rien n'a change. Apres un
// forcage demande a la main, il faut redessiner meme a chiffres identiques,
// sinon le clic n'a aucun effet visible et passe pour mort.
function forceRedraw() { lastDrawKey = ''; lastKey = ''; }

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

let watching = false;

const TORN_READ_RETRY_MS = 200;

function delay(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

async function credentialsChanged() {
  if (disposed) return;
  let key = accountKey(await readCredentials(true));
  // Claude Code remplace le fichier de facon atomique, et c'est exactement ce
  // remplacement que watchFile signale : la lecture peut tomber sur un fichier
  // dechire, readJson rend null, et une cle nulle passerait pour une
  // deconnexion ("Pas de credentials Claude") jusqu'au cycle suivant.
  if (key === null && mem.account !== null) {
    await delay(TORN_READ_RETRY_MS);
    if (disposed) return;
    key = accountKey(await readCredentials(true));
  }
  if (!onAccountChanged(key)) return;
  cooldownUntil = 0;
  cooldownIs429 = false;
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

function baseIntervalMs() {
  return Math.max(30, Number(cfg().get('apiIntervalSeconds')) || 180) * 1000;
}

function jitterMs() {
  const a = Math.max(0, Number(cfg().get('jitterMinSeconds')) || 0);
  const b = Math.max(0, Number(cfg().get('jitterMaxSeconds')) || 0);
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return Math.floor((lo + Math.random() * (hi - lo)) * 1000);
}

function clearTimer() { clearTimeout(timer); timer = undefined; }

function scheduleNext() {
  clearTimer();
  if (disposed) return;
  // Fenetre en arriere-plan : on espace sans couper, Claude Code consomme aussi hors focus.
  const idle = vscode.window.state && vscode.window.state.focused === false;
  const mult = idle ? Math.max(1, Number(cfg().get('idleMultiplier')) || 1) : 1;
  timer = setTimeout(fire, baseIntervalMs() * mult + jitterMs());
}

// Indirection interne : la production ne passe jamais par module.exports, que
// n'importe qui peut reecrire. Les tests remplacent explicitement fetcher.
let fetcher = maybeFetch;

function maybeFetchIfStale(force) {
  if (force) return fetcher(true);
  if (!apiSnap) return fetcher(false);
  if (Date.now() - apiSnap.ts > baseIntervalMs()) return fetcher(false);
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

function bar(pct, w) {
  const p = Math.max(0, Math.min(100, Number(pct) || 0));
  const filled = Math.round(p / 100 * w);
  return FULL.repeat(filled) + EMPTY.repeat(w - filled);
}

function seg(item, text, color) {
  if (!text) { item.hide(); return; }
  item.text = text;
  item.color = color;
  item.show();
}

// U+2007 FIGURE SPACE a la chasse d'un chiffre : sans lui, passer de "9%" a
// "100%" ou perdre le compte a rebours elargit l'item et decale tout ce qui
// suit dans la barre d'etat.
const PAD = '\u2007';

function padTo(text, width) {
  const s = String(text);
  return s.length >= width ? s : s + PAD.repeat(width - s.length);
}

function drawLine(lbl, barItem, valItem, label, data, w, stale, errColor) {
  const known = data && typeof data.pct === 'number' && isFinite(data.pct);
  const pct = known ? Math.round(data.pct) : null;
  seg(lbl, label, undefined);
  seg(barItem, bar(known ? pct : 0, w),
    errColor || ((stale || !known) ? GRAY : colorFor(pct)));
  // 4 pour "100%", 6 pour le plus long compte a rebours ("12h05m"). Le cache
  // CLI n'en fournit pas : reserver sa place laisserait un trou permanent.
  const reset = known && data.reset ? ' ' + padTo(data.reset, 6) : '';
  seg(valItem, padTo(known ? pct + '%' : '--', 4) + reset, undefined);
}

// L'etat de l'API se lit deja sur les barres, grises quand la donnee est
// perimee et teintees quand l'appel echoue, et n'importe quel segment se clique
// pour relancer. Une icone de plus ne dirait rien que la couleur ne dise deja.
function setStatus(src, next) {
  const when = (next > Date.now() + 2000) ? new Date(next).toLocaleTimeString() : 'imminent';
  const key = apiStatus.state + '|' + apiStatus.code + '|' + apiStatus.msg + '|' + src + '|' + when;
  if (key === lastKey) return;
  lastKey = key;
  const srcLabel = src === 'api' ? 'source: API' : (src === 'cache' ? 'source: cache CLI' : 'aucune source');
  let tip = 'API: initialisation';
  if (apiStatus.state === 'ok') tip = 'API OK';
  else if (apiStatus.state === 'cooldown') tip = 'API 429 (limite atteinte)';
  else if (apiStatus.state === 'nocreds') tip = 'Pas de credentials Claude';
  else if (apiStatus.state === 'http') tip = 'API HTTP ' + apiStatus.code;
  else if (apiStatus.state === 'err') tip = 'API erreur: ' + apiStatus.msg;
  const md = new vscode.MarkdownString(undefined, true);
  md.isTrusted = true;
  md.appendMarkdown('**' + tip + '**\n\n');
  md.appendMarkdown(srcLabel + '\n\n');
  md.appendMarkdown('Prochaine actualisation vers ' + when + '\n\n');
  md.appendMarkdown('[$(sync) Forcer l\'actualisation](command:claudeRate.refresh)');
  for (const k of ['l5', 'b5', 'v5', 'l7', 'b7', 'v7']) {
    it[k].tooltip = md;
    it[k].command = 'claudeRate.refresh';
  }
}

function render() {
  if (disposed || !it.l5) return;
  const w = Math.max(4, Math.min(20, Number(cfg().get('barWidth')) || 8));
  const staleMs = Math.max(10, Number(cfg().get('staleSeconds')) || 300) * 1000;

  let snap = apiSnap;
  let src = 'api';
  if (!snap) { snap = csSnapshot(); src = snap ? 'cache' : 'none'; }
  const stale = !snap || (Date.now() - snap.ts > staleMs);

  let next = Date.now();
  if (Date.now() < cooldownUntil) next = cooldownUntil;
  else if (apiSnap) next = apiSnap.ts + baseIntervalMs();

  setStatus(src, next);

  let errColor;
  if (apiStatus.state === 'http' || apiStatus.state === 'err') errColor = '#f14c4c';
  else if (apiStatus.state === 'cooldown' || apiStatus.state === 'nocreds') errColor = '#e59b45';

  const five = snap && snap.five;
  const seven = snap && snap.seven;

  const sig = function (x) { return x ? x.pct + ',' + (x.reset || '') : ''; };
  const key = w + '|' + (stale ? 1 : 0) + '|' + (errColor || '') + '|' + sig(five) + '|' + sig(seven);
  if (key === lastDrawKey) return;
  lastDrawKey = key;

  // Les deux lignes restent affichees meme sans donnee : une barre vide et
  // grise se clique pour relancer, un item cache ne se clique pas.
  drawLine(it.l5, it.b5, it.v5, '5h', five, w, stale, errColor);
  drawLine(it.l7, it.b7, it.v7, '7d', seven, w, stale, errColor);
}

function activate(context) {
  disposed = false;
  const mk = function (prio) {
    const s = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, prio);
    context.subscriptions.push(s);
    return s;
  };
  it.l5 = mk(106); it.b5 = mk(105); it.v5 = mk(104);
  it.l7 = mk(103); it.b7 = mk(102); it.v7 = mk(101);
  context.subscriptions.push(vscode.commands.registerCommand('claudeRate.refresh', function () {
    // cooldownUntil n'est remis a zero que s'il vient du delai interne. Celui
    // d'un 429 est impose par le serveur : le jeter fait retaper aussitot.
    if (!cooldownIs429) { cooldownUntil = 0; }
    lastFetch = 0; failStreak = 0;
    forceRedraw();
    return fire(true);
  }));
  context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(function (e) {
    if (e.affectsConfiguration('claudeRate')) { render(); scheduleNext(); }
  }));
  context.subscriptions.push(vscode.window.onDidChangeWindowState(function (e) {
    if (e.focused) fire();
  }));
  watchCredentials();
  context.subscriptions.push({ dispose: function () { disposed = true; clearTimer(); unwatchCredentials(); } });
  fire();
}

function deactivate() { disposed = true; clearTimer(); unwatchCredentials(); }

// Surface reservee aux tests : l'hote d'extension n'appelle que activate et
// deactivate, mais les fonctions internes n'ont aucun autre point d'entree.
const __test = {
  getToken,
  tokenFromFile,
  curlGet,
  writeApiCache,
  maybeFetch,
  fire,
  render,
  csCacheFile,
  accountKey,
  apiCacheFile,
  onAccountChanged,
  watchCredentials,
  unwatchCredentials,
  credentialsChanged,
  readCredentials,
  stableId,
  setFetcher(fn) { fetcher = fn || maybeFetch; },
  setCallUsage(fn) { usageCaller = fn || callUsage; },
  PAD,
  state: {
    mem,
    getApiSnap() { return apiSnap; },
    setApiSnap(v) { apiSnap = v; },
    getApiStatus() { return apiStatus; },
    getCooldownUntil() { return cooldownUntil; },
    isCooldown429() { return cooldownIs429; },
    getFailStreak() { return failStreak; },
    setCooldownUntil(v, from429) { cooldownUntil = v; cooldownIs429 = from429 === true; },
    setLastFetch(v) { lastFetch = v; },
    setLastForce(v) { lastForce = v; },
    getTimer() { return timer; },
    isFetching() { return fetching; },
    isDisposed() { return disposed; }
  }
};

module.exports = { activate, deactivate, __test };
