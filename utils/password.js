const crypto = require('crypto');

const COMPACT_PREFIX = 's1$';
const COMPACT_SALT_BYTES = 12; // 16 base64url chars
const COMPACT_KEY_LENGTH = 32; // 43 base64url chars -> total 3 + 16 + 1 + 43 = 63 chars (fits VARCHAR(64))

const SCRYPT_PREFIX = 'scrypt_v1$';

function sha256Hex(plain) {
  return crypto.createHash('sha256').update(String(plain), 'utf8').digest('hex');
}

function hashPasswordFromDigest(digestHex) {
  const salt = crypto.randomBytes(COMPACT_SALT_BYTES).toString('base64url');
  const derivedB64Url = crypto.scryptSync(String(digestHex), salt, COMPACT_KEY_LENGTH).toString('base64url');
  return `${COMPACT_PREFIX}${salt}$${derivedB64Url}`;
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

  // Compact salted scrypt format: s1$<saltB64Url>$<derivedB64Url> (63 chars, fits VARCHAR(64))
  if (storedHash.startsWith(COMPACT_PREFIX)) {
    const parts = storedHash.split('$');
    if (parts.length !== 3) {
      return { valid: false, needsUpgrade: false, digest };
    }
    const [, salt, expectedB64Url] = parts;
    if (!salt || !expectedB64Url || !/^[A-Za-z0-9_-]+$/.test(expectedB64Url)) {
      return { valid: false, needsUpgrade: false, digest };
    }
    const expectedBuf = Buffer.from(expectedB64Url, 'base64url');
    if (expectedBuf.length === 0) {
      return { valid: false, needsUpgrade: false, digest };
    }
    const derivedBuf = crypto.scryptSync(digest, salt, expectedBuf.length);
    return {
      valid: safeEqualBuffers(derivedBuf, expectedBuf),
      needsUpgrade: false,
      digest
    };
  }

  // Legacy full-length scrypt_v1 format (kept for backward compatibility)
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
  COMPACT_PREFIX,
  SCRYPT_PREFIX,
  sha256Hex,
  hashPasswordFromDigest,
  hashPasswordFromPlain,
  safeEqualBuffers,
  verifyPassword
};
