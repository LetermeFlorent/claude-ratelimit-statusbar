const path = require('path');
const os = require('os');
const Module = require('module');

const STUB = path.join(__dirname, 'stub-vscode.js');
const EXT = path.join(__dirname, '..', 'extension.js');

const realLoad = Module._load;

// require('vscode') echoue hors de l'hote d'extension. Node resout le
// specificateur avant de consulter require.cache, donc y poser une entree
// 'vscode' ne sert a rien : il faut intercepter le chargement lui-meme.
function installStub() {
  const stub = require(STUB);
  Module._load = function (request) {
    if (request === 'vscode') return stub;
    return realLoad.apply(this, arguments);
  };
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
      Module._load = realLoad;
    }
  };
}

module.exports = { loadExtension };
