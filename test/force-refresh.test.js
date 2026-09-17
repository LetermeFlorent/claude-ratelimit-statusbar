const test = require('node:test');
const assert = require('node:assert');
const { loadExtension } = require('./load-extension.js');

// apiFallback reste actif : c'est justement le chemin reseau qu'on veut voir
// declenche. maybeFetch est remplace par un compteur, aucun appel ne sort.
// activate() est indispensable : render() ecrit dans les items de la barre,
// qui n'existent pas avant. Son propre cycle d'amorcage est retire du compteur.
// deactivate() coupe le timer de scheduleNext, sans quoi le processus de test
// reste en vie jusqu'au cycle suivant.
async function withStubbedFetch(config, fn) {
  const h = loadExtension({ config });
  const calls = [];
  const realMaybeFetch = h.ext.__test.maybeFetch;
  h.ext.__test.maybeFetch = function (force) {
    calls.push(force === true);
    return Promise.resolve();
  };
  try {
    h.ext.activate({ subscriptions: [] });
    calls.length = 0;
    return await fn(h, calls);
  } finally {
    h.ext.deactivate();
    h.ext.__test.maybeFetch = realMaybeFetch;
    h.restore();
  }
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
  } finally { h.ext.deactivate(); h.restore(); }
});
