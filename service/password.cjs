// Password storage and checking. The password itself is never stored:
// only a random salt and an scrypt hash, so the config file reveals nothing.
'use strict';

const crypto = require('node:crypto');

const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };
const MIN_LENGTH = 8;

function validate(password) {
  if (typeof password !== 'string') return 'The password must be text.';
  if (password.length < MIN_LENGTH) return `Use at least ${MIN_LENGTH} characters.`;
  if (password.length > 256) return 'That password is too long.';
  if (!/\S/.test(password)) return 'The password cannot be only spaces.';
  return null;
}

function hash(password, salt = crypto.randomBytes(16)) {
  const key = crypto.scryptSync(password.normalize('NFKC'), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return { salt: salt.toString('hex'), hash: key.toString('hex'), N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p };
}

function check(password, record) {
  if (!record || typeof password !== 'string') return false;
  const key = crypto.scryptSync(password.normalize('NFKC'), Buffer.from(record.salt, 'hex'), SCRYPT.keylen, {
    N: record.N || SCRYPT.N,
    r: record.r || SCRYPT.r,
    p: record.p || SCRYPT.p,
  });
  const stored = Buffer.from(record.hash, 'hex');
  return stored.length === key.length && crypto.timingSafeEqual(stored, key);
}

// Slows down guessing: after three wrong tries, each further try must wait
// 2, 4, 8 ... seconds, up to five minutes.
function delayAfter(failures) {
  if (failures < 3) return 0;
  return Math.min(300, 2 ** (failures - 2)) * 1000;
}

module.exports = { validate, hash, check, delayAfter, MIN_LENGTH };
