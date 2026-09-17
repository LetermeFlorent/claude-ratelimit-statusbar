const test = require('node:test');
const assert = require('node:assert');
const { loadExtension } = require('./load-extension.js');
const { makeSandbox } = require('./sandbox.js');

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
  const box = makeSandbox();
  box.writeCreds('sk-ant-aaaaaaaaaaaa');
  const h = loadExtension({ config: { barWidth: 8, apiFallback: false }, homedir: box.home, tmpdir: box.tmp });
  try {
    const subs = [];
    h.ext.activate({ subscriptions: subs });
    assert.strictEqual(h.vscode.__items.length, 6);
    assert.strictEqual(typeof h.vscode.__commands['claudeRate.refresh'], 'function');
  } finally {
    h.ext.deactivate();
    h.restore();
    box.cleanup();
  }
});

test('PAD est bien un U+2007 FIGURE SPACE, comme son commentaire l annonce', function () {
  const h = loadExtension({ config: {} });
  try {
    assert.strictEqual(h.ext.__test.PAD.length, 1);
    assert.strictEqual(h.ext.__test.PAD.codePointAt(0), 0x2007,
      'PAD doit avoir la chasse d un chiffre, sinon les items se decalent');
  } finally { h.restore(); }
});
