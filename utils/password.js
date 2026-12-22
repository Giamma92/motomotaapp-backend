const crypto = require('crypto');

const SCRYPT_PREFIX = 'scrypt_v1$';
const SCRYPT_KEY_LENGTH = 64;

function sha256Hex(plain) {
  return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

function hashPasswordFromDigest(digestHex) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedHex = crypto.scryptSync(String(digestHex), salt, SCRYPT_KEY_LENGTH).toString('hex');
  return `${SCRYPT_PREFIX}${salt}$${derivedHex}`;
}

function hashPasswordFromPlain(plain) {
  return hashPasswordFromDigest(sha256Hex(plain));
}

function safeEqualBuffers(a, b) {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) {
    return false;
  }
  return crypto.timingSafeEqual(a, b);
}

function verifyPassword(input, storedHash, isPlain = false) {
  if (!input || typeof input !== 'string' || !storedHash || typeof storedHash !== 'string') {
    return { valid: false, needsUpgrade: false, digest: '' };
  }

  const digest = isPlain ? sha256Hex(input) : input;

  if (storedHash.startsWith(SCRYPT_PREFIX)) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) {
      return { valid: false, needsUpgrade: false, digest };
    }
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex || !/^[0-9a-fA-F]+$/.test(expectedHex)) {
      return { valid: false, needsUpgrade: false, digest };
    }
    const expectedBuf = Buffer.from(expectedHex, 'hex');
    const derivedBuf = crypto.scryptSync(digest, salt, expectedBuf.length);
    return {
      valid: safeEqualBuffers(derivedBuf, expectedBuf),
      needsUpgrade: false,
      digest
    };
  }

  // Legacy unsalted SHA-256 stored in DB
  const valid = safeEqualBuffers(Buffer.from(digest, 'utf8'), Buffer.from(storedHash, 'utf8'));
  return {
    valid,
    needsUpgrade: valid,
    digest
  };
}

module.exports = {
  SCRYPT_PREFIX,
  sha256Hex,
  hashPasswordFromDigest,
  hashPasswordFromPlain,
  safeEqualBuffers,
  verifyPassword
};
