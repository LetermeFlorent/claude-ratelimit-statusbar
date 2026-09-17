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
