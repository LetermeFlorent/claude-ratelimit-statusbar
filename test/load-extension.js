const path = require('path');
const os = require('os');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const STUB = path.join(__dirname, 'stub-vscode.js');
const EXT = path.join(ROOT, 'extension.js');

const realLoad = Module._load;

function insideRepo(file) {
  if (!file) return false;
  const rel = path.relative(ROOT, file);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function installStub() {
  const stub = require(STUB);
  Module._load = function (request, parent) {
    if (request === 'vscode' && parent && insideRepo(parent.filename)) return stub;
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
