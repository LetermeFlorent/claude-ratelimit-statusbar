const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { loadExtension } = require('./load-extension.js');
const { makeSandbox } = require('./sandbox.js');

// apiFallback reste actif : c'est justement le chemin reseau qu'on veut voir
// declenche. Le fetcher interne est remplace par un compteur, aucun appel ne
// sort. activate() est indispensable : render() ecrit dans les items de la
// barre, qui n'existent pas avant. Son propre cycle d'amorcage est retire du
// compteur. deactivate() coupe le timer de scheduleNext, sans quoi le processus
// de test reste en vie jusqu'au cycle suivant.
async function withStubbedFetch(config, fn) {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa');
  const h = loadExtension({ config, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) {
    calls.push(force === true);
    return Promise.resolve();
  });
  try {
    h.ext.activate({ subscriptions: [] });
    calls.length = 0;
    return await fn(h, calls);
  } finally {
    h.ext.deactivate();
    h.ext.__test.setFetcher(null);
    h.restore();
    box.cleanup();
  }
}

test('fire(true) atteint le fetcher meme avec un snapshot frais', async function () {
  await withStubbedFetch({ apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 },
    async function (h, calls) {
      h.ext.__test.state.setApiSnap({ five: { pct: 10, reset: '2h00m' }, seven: null, ts: Date.now() });
      await h.ext.__test.fire(true);
      assert.strictEqual(calls.length, 1, 'un forcage doit appeler le fetcher');
      assert.strictEqual(calls[0], true, 'le fetcher doit recevoir force=true');
    });
});

test('fire() sans forcage ne rappelle pas le fetcher sur un snapshot frais', async function () {
  await withStubbedFetch({ apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 },
    async function (h, calls) {
      h.ext.__test.state.setApiSnap({ five: { pct: 10, reset: '2h00m' }, seven: null, ts: Date.now() });
      await h.ext.__test.fire(false);
      assert.strictEqual(calls.length, 0, 'un cycle normal ne doit rien redemander');
    });
});

test('la commande claudeRate.refresh force le cycle et reautorise le redessin', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa');
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) { calls.push(force === true); return Promise.resolve(); });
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
  } finally { h.ext.deactivate(); h.ext.__test.setFetcher(null); h.restore(); box.cleanup(); }
});

// activate() lance son propre cycle d'amorcage. Tant qu'il est en vol, un
// forcage se met simplement en attente : les tests attendent donc qu'il retombe.
async function settle(h) {
  for (let i = 0; i < 200 && h.ext.__test.state.isFetching(); i++) {
    await new Promise(function (r) { setTimeout(r, 5); });
  }
}

// Ici c'est le VRAI maybeFetch qui tourne, seul callUsage est bouchonne : c'est
// la seule facon de prouver que force=true traverse bien les deux gardes.
function stubUsage(h, sent) {
  h.ext.__test.setCallUsage(function () {
    sent.push(1);
    return Promise.resolve({
      status: 200,
      body: JSON.stringify({
        five_hour: { utilization: 33, resets_at: new Date(Date.now() + 3600000).toISOString() },
        seven_day: { utilization: 12, resets_at: new Date(Date.now() + 86400000).toISOString() }
      })
    });
  });
}

test('maybeFetch(true) appelle l API malgre un cooldown interne et un cache disque frais', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const sent = [];
  stubUsage(h, sent);
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    await h.ext.__test.getToken();
    // Cache disque tout frais pour ce compte, plus un cooldown interne futur.
    fs.writeFileSync(h.ext.__test.apiCacheFile(),
      JSON.stringify({ five: { pct: 1, reset: '' }, seven: null, ts: Date.now(), fetchingUntil: 0 }));
    h.ext.__test.state.setCooldownUntil(Date.now() + 600000, false);
    h.ext.__test.state.setLastFetch(Date.now());
    h.ext.__test.state.setLastForce(0);
    sent.length = 0;

    await h.ext.__test.maybeFetch(true);

    assert.strictEqual(sent.length, 1, 'le forcage doit atteindre l API');
    assert.strictEqual(h.ext.__test.state.getApiSnap().five.pct, 33,
      'le snapshot doit venir de la reponse, pas du cache disque');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('maybeFetch(false) respecte le cache disque frais', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const sent = [];
  stubUsage(h, sent);
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    await h.ext.__test.getToken();
    fs.writeFileSync(h.ext.__test.apiCacheFile(),
      JSON.stringify({ five: { pct: 7, reset: '' }, seven: null, ts: Date.now(), fetchingUntil: 0 }));
    h.ext.__test.state.setLastFetch(0);
    h.ext.__test.state.setCooldownUntil(0, false);
    sent.length = 0;

    await h.ext.__test.maybeFetch(false);

    assert.strictEqual(sent.length, 0, 'un cycle normal ne doit pas doubler le cache disque');
    assert.strictEqual(h.ext.__test.state.getApiSnap().five.pct, 7);
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('un forcage pendant un cooldown 429 ne retape pas et garde le backoff', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const sent = [];
  stubUsage(h, sent);
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    const until = Date.now() + 300000;
    h.ext.__test.state.setCooldownUntil(until, true);
    h.ext.__test.state.setLastForce(0);
    sent.length = 0;

    await h.vscode.__commands['claudeRate.refresh']();

    assert.strictEqual(sent.length, 0, 'un 429 impose par le serveur ne se contourne pas au clic');
    assert.strictEqual(h.ext.__test.state.getCooldownUntil(), until,
      'le backoff 429 doit survivre au clic');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('deux forcages rapproches ne partent pas deux fois', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const sent = [];
  stubUsage(h, sent);
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setLastForce(0);
    sent.length = 0;
    await h.ext.__test.maybeFetch(true);
    await h.ext.__test.maybeFetch(true);
    assert.strictEqual(sent.length, 1, 'le plancher entre deux forcages doit tenir');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('un forcage pendant un appel en vol est rejoue au lieu d etre perdu', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const sent = [];
  let release, armed = false;
  const gate = new Promise(function (r) { release = r; });
  h.ext.__test.setCallUsage(async function () {
    sent.push(1);
    if (armed) { armed = false; await gate; }
    return {
      status: 200,
      body: JSON.stringify({ five_hour: { utilization: 5, resets_at: new Date(Date.now() + 3600000).toISOString() }, seven_day: null })
    };
  });
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setLastForce(0);
    sent.length = 0;
    armed = true;
    const inFlight = h.ext.__test.maybeFetch(true);
    await new Promise(function (r) { setTimeout(r, 20); });
    const clicked = h.ext.__test.maybeFetch(true);
    release();
    await Promise.all([inFlight, clicked]);
    assert.strictEqual(sent.length, 2, 'le clic recu pendant l appel doit repartir apres');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('le cache herite sans suffixe de compte est supprime au premier cycle', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const legacy = path.join(box.tmp, 'claude-ratelimit-api-cache.json');
  fs.writeFileSync(legacy, JSON.stringify({ five: { pct: 99, reset: '' }, seven: null, ts: Date.now() }));
  const sent = [];
  stubUsage(h, sent);
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setLastForce(0);
    await h.ext.__test.maybeFetch(true);
    assert.strictEqual(fs.existsSync(legacy), false,
      'le cache de la 0.5.0 peut porter les chiffres d un autre compte');
    assert.notStrictEqual(h.ext.__test.state.getApiSnap().five.pct, 99);
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});

test('rien ne se replanifie apres deactivate', async function () {
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 30, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  let release, armed = false;
  const gate = new Promise(function (r) { release = r; });
  const sent = [];
  h.ext.__test.setCallUsage(async function () {
    sent.push(1);
    if (armed) { armed = false; await gate; }
    return { status: 200, body: JSON.stringify({ five_hour: { utilization: 5, resets_at: new Date(Date.now() + 3600000).toISOString() }, seven_day: null }) };
  });
  try {
    h.ext.activate({ subscriptions: [] });
    await settle(h);
    h.ext.__test.state.setLastForce(0);
    armed = true;
    const inFlight = h.ext.__test.fire(true);
    await new Promise(function (r) { setTimeout(r, 20); });
    h.ext.deactivate();
    release();
    await inFlight;
    assert.strictEqual(h.ext.__test.state.isDisposed(), true);
    assert.strictEqual(h.ext.__test.state.getTimer(), undefined,
      'le fire en vol ne doit pas rearmer le timer apres deactivate');
  } finally { h.ext.deactivate(); h.ext.__test.setCallUsage(null); h.restore(); box.cleanup(); }
});
