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

async function refreshToken(refresh) {
  const r = await fetch(TOKEN_URL, {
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

function curlGet(url, headers) {
  const args = ['-s', '-w', '\n__H:%{http_code}'];
  for (const k in headers) { args.push('-H', k + ': ' + headers[k]); }
  args.push(url);
  return new Promise(function (resolve) {
    cp.execFile('curl', args, { encoding: 'utf8', timeout: 8000 }, function (_e, stdout) {
      const out = stdout || '';
      const i = out.lastIndexOf('__H:');
      resolve({ status: i >= 0 ? parseInt(out.slice(i + 4), 10) : 0, body: i >= 0 ? out.slice(0, i) : out });
    });
  });
}

async function callUsage(token) {
  const headers = { Authorization: 'Bearer ' + token, 'anthropic-beta': 'oauth-2025-04-20', 'Content-Type': 'application/json' };
  try {
    const r = await fetch(USAGE_URL, { headers });
    const body = await r.text();
    if (r.status === 403 && body.indexOf('Request not allowed') >= 0) return curlGet(USAGE_URL, headers);
    return { status: r.status, body };
  } catch (_) { return curlGet(USAGE_URL, headers); }
}

let apiSnap = null;
let apiStatus = { state: 'init', code: 0, msg: '' };
let cooldownUntil = 0, lastFetch = 0, fetching = false, failStreak = 0;

function writeApiCache(o) { try { fs.writeFileSync(apiCacheFile(), JSON.stringify(o)); } catch (_) { } }

async function maybeFetch(force) {
  const now = Date.now();
  if (fetching) return;
  if (!force && (now < cooldownUntil || now - lastFetch < API_MIN_INTERVAL)) return;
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
  fetching = true; lastFetch = now;
  writeApiCache(Object.assign({}, disk || {}, { fetchingUntil: now + 8000 }));
  try {
    const tok = await getToken();
    if (!tok) { apiStatus = { state: 'nocreds', code: 0, msg: CRED }; render(); return; }
    const r = await callUsage(tok);
    if (r.status === 429) { failStreak++; const back = Math.min(600000, 60000 * Math.pow(2, failStreak - 1)) + Math.floor(Math.random() * failStreak * 5000); cooldownUntil = Date.now() + back; apiStatus = { state: 'cooldown', code: 429, msg: 'retry ' + Math.round(back / 1000) + 's' }; render(); return; }
    if (r.status !== 200) { apiStatus = { state: 'http', code: r.status, msg: (r.body || '').slice(0, 120) }; render(); return; }
    const d = JSON.parse(r.body);
    const mk = function (x) { return x ? { pct: Math.round(x.utilization), reset: fmtDur(x.resets_at) } : null; };
    failStreak = 0;
    apiSnap = { five: mk(d.five_hour), seven: mk(d.seven_day), ts: Date.now() };
    apiStatus = { state: 'ok', code: 200, msg: '' };
    writeApiCache({ five: apiSnap.five, seven: apiSnap.seven, ts: apiSnap.ts, fetchingUntil: 0 });
    render();
  } catch (e) { apiStatus = { state: 'err', code: 0, msg: String((e && e.message) || e) }; render(); }
  finally { fetching = false; }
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

async function credentialsChanged() {
  const j = await readCredentials(true);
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

function baseIntervalMs() {
  return Math.max(30, Number(cfg().get('apiIntervalSeconds')) || 180) * 1000;
}

function jitterMs() {
  const a = Math.max(0, Number(cfg().get('jitterMinSeconds')) || 0);
  const b = Math.max(0, Number(cfg().get('jitterMaxSeconds')) || 0);
  const lo = Math.min(a, b), hi = Math.max(a, b);
  return Math.floor((lo + Math.random() * (hi - lo)) * 1000);
}

function scheduleNext() {
  clearTimeout(timer);
  // Fenetre en arriere-plan : on espace sans couper, Claude Code consomme aussi hors focus.
  const idle = vscode.window.state && vscode.window.state.focused === false;
  const mult = idle ? Math.max(1, Number(cfg().get('idleMultiplier')) || 1) : 1;
  timer = setTimeout(fire, baseIntervalMs() * mult + jitterMs());
}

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
  const mk = function (prio) {
    const s = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, prio);
    context.subscriptions.push(s);
    return s;
  };
  it.l5 = mk(106); it.b5 = mk(105); it.v5 = mk(104);
  it.l7 = mk(103); it.b7 = mk(102); it.v7 = mk(101);
  context.subscriptions.push(vscode.commands.registerCommand('claudeRate.refresh', function () {
    cooldownUntil = 0; lastFetch = 0; failStreak = 0;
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
  context.subscriptions.push({ dispose: function () { clearTimeout(timer); unwatchCredentials(); } });
  fire();
}

function deactivate() { clearTimeout(timer); unwatchCredentials(); }

// Surface reservee aux tests : l'hote d'extension n'appelle que activate et
// deactivate, mais les fonctions internes n'ont aucun autre point d'entree.
const __test = {
  getToken,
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
  PAD,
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
