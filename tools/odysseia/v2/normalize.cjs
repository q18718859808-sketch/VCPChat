'use strict';

function normalizeDecorative(text) {
  if (typeof text !== 'string' || !text) return '';
  const map = {
    '\u1D00': 'a', '\u0299': 'b', '\u1D04': 'c', '\u1D05': 'd', '\u1D07': 'e',
    '\uA730': 'f', '\u0262': 'g', '\u029C': 'h', '\u026A': 'i', '\u1D0A': 'j',
    '\u1D0B': 'k', '\u029F': 'l', '\u1D0D': 'm', '\u0274': 'n', '\u1D0F': 'o',
    '\u1D18': 'p', '\u01EB': 'q', '\uA7AF': 'q', '\u0280': 'r', '\uA731': 's',
    '\u1D1B': 't', '\u1D1C': 'u', '\u1D20': 'v', '\u1D21': 'w', '\u028F': 'y',
    '\u1D22': 'z'
  };
  let out = '';
  const pre = text.replace(/[\uFE31\u2502]/g, '|');
  for (const ch of pre.normalize('NFKC')) {
    const code = ch.codePointAt(0);
    if ((code >= 0x200B && code <= 0x200F) ||
        (code >= 0x202A && code <= 0x202E) ||
        code === 0x2060 ||
        (code >= 0x2066 && code <= 0x2069) ||
        code === 0xFEFF) {
      continue;
    }
    out += map[ch] || ch;
  }
  return out.replace(/\s+/g, ' ').trim();
}

function normalizeForMatch(text) {
  return normalizeDecorative(text).toLowerCase();
}

module.exports = { normalizeDecorative, normalizeForMatch };