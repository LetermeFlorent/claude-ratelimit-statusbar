const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const { loadExtension } = require('./load-extension.js');
const { makeSandbox } = require('./sandbox.js');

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

test('la rotation du jeton d un meme compte ne change pas la cle', function () {
  const h = loadExtension({ config: {} });
  try {
    const before = h.ext.__test.accountKey({
      organizationUuid: 'org-1111',
      claudeAiOauth: { accessToken: 'sk-ant-aaaaaaaaaaaa', expiresAt: 1 }
    });
    const after = h.ext.__test.accountKey({
      organizationUuid: 'org-1111',
      claudeAiOauth: { accessToken: 'sk-ant-zzzzzzzzzzzz', expiresAt: 2 }
    });
    assert.strictEqual(before, after, 'un jeton rafraichi reste le meme compte');
    assert.notStrictEqual(before, h.ext.__test.accountKey({
      organizationUuid: 'org-2222',
      claudeAiOauth: { accessToken: 'sk-ant-aaaaaaaaaaaa', expiresAt: 1 }
    }), 'deux organisations restent deux comptes');
  } finally { h.restore(); }
});

test('onAccountChanged rend false sur une rotation de jeton du meme compte', function () {
  const h = loadExtension({ config: {} });
  try {
    const credsV1 = { organizationUuid: 'org-1111', claudeAiOauth: { accessToken: 'sk-ant-aaaaaaaaaaaa' } };
    const credsV2 = { organizationUuid: 'org-1111', claudeAiOauth: { accessToken: 'sk-ant-zzzzzzzzzzzz' } };
    assert.strictEqual(h.ext.__test.onAccountChanged(h.ext.__test.accountKey(credsV1)), true);
    h.ext.__test.state.setApiSnap({ five: { pct: 40, reset: '' }, seven: null, ts: Date.now() });
    assert.strictEqual(h.ext.__test.onAccountChanged(h.ext.__test.accountKey(credsV2)), false,
      'meme compte, jeton different : aucun changement de compte');
    assert.notStrictEqual(h.ext.__test.state.getApiSnap(), null,
      'le snapshot ne doit pas etre jete pour une simple rotation');
  } finally { h.restore(); }
});

test('l identifiant stable prime sur le jeton', function () {
  const h = loadExtension({ config: {} });
  try {
    assert.strictEqual(h.ext.__test.stableId({ organizationUuid: 'org-1111' }), 'organizationUuid:org-1111');
    assert.strictEqual(h.ext.__test.stableId({ claudeAiOauth: { accessToken: 'sk-ant-aaaaaaaaaaaa' } }), null,
      'sans champ stable, il faut bien retomber sur le jeton');
  } finally { h.restore(); }
});

test('le chemin du cache disque depend du compte', function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa');
    h.ext.__test.state.mem.account = h.ext.__test.accountKey({ organizationUuid: 'org-1111' });
    const first = h.ext.__test.apiCacheFile();
    h.ext.__test.state.mem.account = h.ext.__test.accountKey({ organizationUuid: 'org-2222' });
    const second = h.ext.__test.apiCacheFile();
    assert.notStrictEqual(first, second, 'deux comptes ne doivent pas partager un fichier de cache');
    assert.ok(first.startsWith(box.tmp));
  } finally { h.restore(); box.cleanup(); }
});

test('getToken relit les credentials et abandonne le jeton de l ancien compte', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
    const t1 = await h.ext.__test.getToken();
    assert.strictEqual(t1, 'sk-ant-aaaaaaaaaaaa');

    h.ext.__test.state.setApiSnap({ five: { pct: 77, reset: '1h00m' }, seven: null, ts: Date.now() });
    box.writeCreds('sk-ant-bbbbbbbbbbbb', { organizationUuid: 'org-2222' });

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

test('un changement du fichier de credentials declenche un cycle force', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) { calls.push(force === true); return Promise.resolve(); });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    h.ext.__test.state.setApiSnap({ five: { pct: 12, reset: '3h00m' }, seven: null, ts: Date.now() });
    calls.length = 0;

    box.writeCreds('sk-ant-bbbbbbbbbbbb', { organizationUuid: 'org-2222' });
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(h.ext.__test.state.mem.accessToken, null,
      'le jeton en memoire doit avoir ete jete');
    assert.strictEqual(calls.length, 1, 'le changement doit declencher un cycle');
    assert.strictEqual(calls[0], true, 'ce cycle doit etre force');
  } finally { h.ext.deactivate(); h.ext.__test.setFetcher(null); h.restore(); box.cleanup(); }
});

test('un fichier reecrit sans changer de compte ne declenche aucun cycle', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) { calls.push(force === true); return Promise.resolve(); });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    calls.length = 0;

    box.writeCreds('sk-ant-zzzzzzzzzzzz', { organizationUuid: 'org-1111' });
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(calls.length, 0, 'un rafraichissement de jeton du meme compte ne doit rien relancer');
  } finally { h.ext.deactivate(); h.ext.__test.setFetcher(null); h.restore(); box.cleanup(); }
});

test('une lecture dechiree ne passe pas pour une deconnexion', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) { calls.push(force === true); return Promise.resolve(); });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    const account = h.ext.__test.state.mem.account;
    calls.length = 0;

    box.writeRaw('{"claudeAiOauth": {"acce');
    setTimeout(function () { box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' }); }, 40);
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(h.ext.__test.state.mem.account, account,
      'la relecture doit retrouver le compte au lieu de conclure a une absence');
    assert.strictEqual(calls.length, 0, 'aucun cycle force sur une lecture dechiree');
  } finally { h.ext.deactivate(); h.ext.__test.setFetcher(null); h.restore(); box.cleanup(); }
});

test('credentialsChanged ne fait rien apres deactivate', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: true, apiIntervalSeconds: 180, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  const calls = [];
  h.ext.__test.setFetcher(function (force) { calls.push(force === true); return Promise.resolve(); });
  try {
    box.writeCreds('sk-ant-aaaaaaaaaaaa', { organizationUuid: 'org-1111' });
    h.ext.activate({ subscriptions: [] });
    await h.ext.__test.getToken();
    h.ext.deactivate();
    calls.length = 0;

    box.writeCreds('sk-ant-bbbbbbbbbbbb', { organizationUuid: 'org-2222' });
    await h.ext.__test.credentialsChanged();

    assert.strictEqual(calls.length, 0, 'un rappel de watchFile en retard ne doit plus rien lancer');
  } finally { h.ext.deactivate(); h.ext.__test.setFetcher(null); h.restore(); box.cleanup(); }
});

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

test('en connexion distante, les credentials du serveur sont lus quand ceux du PC manquent', async function () {
  const box = makeSandbox();
  const h = loadExtension({ config: {}, homedir: box.home, tmpdir: box.tmp });
  const stub = require('./stub-vscode.js');
  try {
    const asked = [];
    stub.env.remoteName = 'ssh-remote';
    stub.workspace.workspaceFolders = [{ uri: { scheme: 'vscode-remote', path: '/home/claude/projet', with(o) { return Object.assign({ scheme: 'vscode-remote' }, o); } } }];
    stub.workspace.fs.readFile = function (uri) {
      asked.push(uri.path);
      return Promise.resolve(Buffer.from(JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-remote0000' } })));
    };
    const c = await h.ext.__test.readCredentials();
    assert.strictEqual(c.claudeAiOauth.accessToken, 'sk-ant-remote0000');
    assert.deepStrictEqual(asked, ['/home/claude/.claude/.credentials.json']);
  } finally { h.restore(); box.cleanup(); }
});

test('activate n ecrit jamais dans le vrai home', function () {
  const box = makeSandbox();
  const h = loadExtension({ config: { apiFallback: false, barWidth: 8 }, homedir: box.home, tmpdir: box.tmp });
  try {
    h.ext.activate({ subscriptions: [] });
    assert.ok(fs.existsSync(box.home), 'le home de bac a sable doit etre celui utilise');
  } finally { h.ext.deactivate(); h.restore(); box.cleanup(); }
});
