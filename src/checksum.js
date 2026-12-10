'use strict';

/**
 * Adler-32. Implemented identically in the Lua loader so the server only
 * releases the payload tail when the embedded head is unmodified.
 */
function checksum(text) {
  const bytes = Buffer.from(text, 'latin1');
  let a = 1;
  let b = 0;

  for (const byte of bytes) {
    a = (a + byte) % 65521;
    b = (b + a) % 65521;
  }

  return b * 65536 + a;
}

function powHash(text) {
  let hash = 0;
  for (const byte of Buffer.from(text, 'latin1'))
    hash = (hash * 131 + byte) % 2147483648;

  return hash;
}

function validPow(token, nonce, bits) {
  if (bits <= 0) return true;
  return powHash(`${token}:${nonce}`) % (2 ** bits) === 0;
}

module.exports = {checksum, powHash, validPow};
