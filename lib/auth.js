import { randomBytes, scryptSync, timingSafeEqual, createHash, randomInt } from 'node:crypto';

export const newId = () => randomBytes(9).toString('base64url');
export const newToken = () => randomBytes(32).toString('base64url');
export const hashToken = (token) => createHash('sha256').update(token).digest('base64url');

export function hashPin(pin) {
  const salt = randomBytes(16).toString('base64url');
  const hash = scryptSync(pin, salt, 32).toString('base64url');
  return { salt, hash };
}

export function verifyPin(pin, salt, hash) {
  if (!salt || !hash) return false;
  const a = scryptSync(pin, salt, 32);
  const b = Buffer.from(hash, 'base64url');
  return a.length === b.length && timingSafeEqual(a, b);
}

const CODE_WORDS = [
  'JINGLE', 'TINSEL', 'COCOA', 'SLEIGH', 'COOKIE', 'MITTEN', 'GARLAND', 'SPRUCE',
  'HOLLY', 'FROSTY', 'PUDDING', 'NUTMEG', 'GINGER', 'WREATH', 'EGGNOG', 'CAROL',
  'PINECONE', 'SNOWDRIFT', 'TOFFEE', 'CINNAMON', 'SPARKLE', 'BAUBLE', 'CHIMNEY', 'FIRESIDE',
];

// Unambiguous alphabet: no 0/O or 1/I, which are easy to misread in a group chat.
const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

// New codes are a word plus 6 characters. Older WORD-1234 codes are left as
// stored; lookup is an exact match, so they keep working.
export function newFamilyCode(taken) {
  for (;;) {
    const word = CODE_WORDS[randomInt(CODE_WORDS.length)];
    let tail = '';
    for (let i = 0; i < 6; i++) tail += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
    const code = `${word}-${tail}`;
    if (!taken(code)) return code;
  }
}
