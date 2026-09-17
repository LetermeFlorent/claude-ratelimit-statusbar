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
