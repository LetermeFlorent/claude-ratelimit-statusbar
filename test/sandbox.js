const fs = require('fs');
const os = require('os');
const path = require('path');

// Tout test qui appelle activate() doit recevoir ce home : sans lui, CRED
// pointe sur le vrai ~/.claude/.credentials.json, l'extension y pose un
// scrutateur toutes les deux secondes et le chemin d'appel peut atteindre le
// reseau avec les credentials de la machine.
function makeSandbox() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'crl-test-'));
  fs.mkdirSync(path.join(root, 'home', '.claude'), { recursive: true });
  fs.mkdirSync(path.join(root, 'tmp'), { recursive: true });
  return {
    root,
    home: path.join(root, 'home'),
    tmp: path.join(root, 'tmp'),
    credPath: path.join(root, 'home', '.claude', '.credentials.json'),
    writeCreds(token, extra) {
      const j = Object.assign({
        claudeAiOauth: { accessToken: token, refreshToken: 'r-' + token, expiresAt: Date.now() + 3600000 }
      }, extra || {});
      fs.writeFileSync(this.credPath, JSON.stringify(j));
    },
    writeRaw(text) { fs.writeFileSync(this.credPath, text); },
    cleanup() { fs.rmSync(root, { recursive: true, force: true }); }
  };
}

module.exports = { makeSandbox };
