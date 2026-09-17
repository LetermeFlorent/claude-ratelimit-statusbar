const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const cp = require('child_process');
const { loadExtension } = require('./load-extension.js');
const { makeSandbox } = require('./sandbox.js');

const TOKEN = 'sk-ant-secret-token-0001';

async function settle(h) {
  for (let i = 0; i < 200 && h.ext.__test.state.isFetching(); i++) {
    await new Promise(function (r) { setTimeout(r, 5); });
  }
}

function boot(config) {
  const box = makeSandbox();
  box.writeCreds(TOKEN, { organizationUuid: 'org-1111' });
  const h = loadExtension({
    config: Object.assign({ apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, config || {}),
    homedir: box.home,
    tmpdir: box.tmp
  });
  return { box, h };
}

test('curlGet ne met jamais le jeton dans la ligne de commande', async function () {
  const { box, h } = boot();
  const realExecFile = cp.execFile;
  let seenArgs = null, seenStdin = '';
  cp.execFile = function (file, args, opts, cb) {
    seenArgs = args;
    const fake = {
      stdin: {
        on() { },
        end(data) { seenStdin = String(data); setTimeout(function () { cb(null, 'body\n__H:200'); }, 0); }
      }
    };
    return fake;
  };
  try {
    const r = await h.ext.__test.curlGet('https://example.invalid/usage',
      { Authorization: 'Bearer ' + TOKEN, 'anthropic-beta': 'oauth-2025-04-20' });
    assert.strictEqual(r.status, 200);
    assert.strictEqual(r.body, 'body\n');
    for (const a of seenArgs) {
      assert.ok(String(a).indexOf(TOKEN) < 0,
        'la table des processus est lisible par toute la session : ' + a);
    }
    assert.ok(seenArgs.indexOf('@-') >= 0, 'les en-tetes doivent venir de stdin');
    assert.ok(seenStdin.indexOf('Authorization: Bearer ' + TOKEN) >= 0);
    assert.ok(seenStdin.indexOf('anthropic-beta: oauth-2025-04-20') >= 0);
  } finally {
    cp.execFile = realExecFile;
    h.restore();
    box.cleanup();
  }
});

test('une reponse HTTP non 200 impose un recul, jetable au clic', async function () {
  const { box, h } = boot();
  h.ext.__test.setCallUsage(function () { return Promise.resolve({ status: 500, body: 'boom' }); });
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setCooldownUntil(0, false);
    h.ext.__test.state.setLastFetch(0);
    h.ext.__test.state.setLastForce(0);

    await h.ext.__test.maybeFetch(true);

    assert.strictEqual(h.ext.__test.state.getApiStatus().code, 500);
    assert.ok(h.ext.__test.state.getCooldownUntil() > Date.now(),
      'un 500 en boucle ne doit pas se retaper toutes les 180 s');
    assert.strictEqual(h.ext.__test.state.isCooldown429(), false,
      'le recul est interne, le clic doit pouvoir le jeter');

    assert.ok(h.ext.__test.state.getFailStreak() > 0);

    await h.vscode.__commands['claudeRate.refresh']();
    assert.strictEqual(h.ext.__test.state.getCooldownUntil(), 0,
      'un recul interne se jette au clic, contrairement a celui d un 429');
    assert.strictEqual(h.ext.__test.state.getFailStreak(), 0);
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('le cache disque ne laisse aucun temporaire derriere lui', async function () {
  const { box, h } = boot();
  const sent = [];
  h.ext.__test.setCallUsage(function () {
    sent.push(1);
    return Promise.resolve({
      status: 200,
      body: JSON.stringify({
        five_hour: { utilization: 44, resets_at: new Date(Date.now() + 3600000).toISOString() },
        seven_day: null
      })
    });
  });
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setLastForce(0);
    await h.ext.__test.maybeFetch(true);

    const cache = h.ext.__test.apiCacheFile();
    assert.strictEqual(JSON.parse(fs.readFileSync(cache, 'utf8')).five.pct, 44,
      'le fichier doit etre complet et lisible');
    const strays = fs.readdirSync(box.tmp).filter(function (n) { return n.endsWith('.tmp'); });
    assert.deepStrictEqual(strays, [], 'le rename doit avoir consomme le temporaire');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('un echec de renouvellement retombe sur le jeton que le CLI a ecrit', async function () {
  const { box, h } = boot();
  const realFetch = globalThis.fetch;
  // Le renouvellement doit echouer sans toucher au reseau.
  globalThis.fetch = function () { return Promise.reject(new Error('hors ligne')); };
  try {
    // Jeton expire, donc getToken passe par le renouvellement.
    fs.writeFileSync(box.credPath, JSON.stringify({
      organizationUuid: 'org-1111',
      claudeAiOauth: { accessToken: TOKEN, refreshToken: 'r-' + TOKEN, expiresAt: Date.now() - 1000 }
    }));
    assert.strictEqual(await h.ext.__test.getToken(), null,
      'sans jeton neuf sur le disque, rien a servir');

    // Une autre fenetre, ou le CLI, a gagne la course et mis le fichier a jour.
    fs.writeFileSync(box.credPath, JSON.stringify({
      organizationUuid: 'org-1111',
      claudeAiOauth: { accessToken: 'sk-ant-secret-token-0002', refreshToken: 'r2', expiresAt: Date.now() + 3600000 }
    }));
    h.ext.__test.state.mem.accessToken = null;
    h.ext.__test.state.mem.expiresAt = 0;

    assert.strictEqual(await h.ext.__test.getToken(), 'sk-ant-secret-token-0002',
      'le jeton du gagnant doit etre repris au lieu d afficher "pas de credentials"');
  } finally {
    globalThis.fetch = realFetch;
    h.ext.deactivate();
    h.restore();
    box.cleanup();
  }
});
