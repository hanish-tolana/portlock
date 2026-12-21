// Proof that the program answering on Portlock's channel is the real service.
//
// On Windows any program can open a named pipe called "portlock" while the service is not running,
// and the app would then hand it the password. So the service keeps a signing key in its protected
// folder and publishes the matching public key in a folder that everyone can read and only
// administrators can change. The app sends a random challenge and only goes on when the answer
// carries a valid signature. (On a Mac the socket lives in /var/run, where only root can create it.)
'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const PREFIX = 'portlock-hello:';
const publicKeyFile = (dir) => path.join(dir, 'public', 'service-key.pem');
const privateKeyFile = (dir) => path.join(dir, 'service-key.pem');

// Loads the service's key pair, creating it on the first start. `protect` locks the folders down.
function load(dir, { protect = false } = {}) {
  const pubDir = path.dirname(publicKeyFile(dir));
  fs.mkdirSync(pubDir, { recursive: true });
  let privateKey;
  try {
    privateKey = crypto.createPrivateKey(fs.readFileSync(privateKeyFile(dir), 'utf8'));
  } catch {
    privateKey = crypto.generateKeyPairSync('ed25519').privateKey;
    fs.writeFileSync(privateKeyFile(dir), privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
  }
  const pem = crypto.createPublicKey(privateKey).export({ type: 'spki', format: 'pem' });
  let current = '';
  try {
    current = fs.readFileSync(publicKeyFile(dir), 'utf8');
  } catch {
    /* not published yet */
  }
  if (current !== pem) fs.writeFileSync(publicKeyFile(dir), pem);
  if (protect && process.platform === 'win32') {
    try {
      // SYSTEM and administrators: full control. Everyone else: read only.
      execFileSync('icacls.exe', [pubDir, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', '*S-1-5-32-545:(OI)(CI)RX'], { windowsHide: true, stdio: 'ignore' });
    } catch {
      /* the app then cannot read the key and falls back to an unchecked connection */
    }
  }
  return {
    sign(nonce) {
      if (typeof nonce !== 'string' || nonce.length < 16 || nonce.length > 200) throw new Error('Bad challenge');
      return { signature: crypto.sign(null, Buffer.from(PREFIX + nonce), privateKey).toString('base64') };
    },
  };
}

// Reads the published public key. Returns null when there is none to read (the service has never
// run on this computer, or this platform does not use one).
function readPublicKey(dir) {
  try {
    return crypto.createPublicKey(fs.readFileSync(publicKeyFile(dir), 'utf8'));
  } catch {
    return null;
  }
}

function newNonce() {
  return crypto.randomBytes(32).toString('base64url');
}

function check(publicKey, nonce, signature) {
  try {
    return crypto.verify(null, Buffer.from(PREFIX + nonce), publicKey, Buffer.from(String(signature || ''), 'base64'));
  } catch {
    return false;
  }
}

module.exports = { load, readPublicKey, newNonce, check, publicKeyFile };
