/**
 * Key derivation and authenticated encryption for the account server. The
 * server holds no master key:
 *
 *  - every user has a random 32-byte data key (DEK) that encrypts their data;
 *  - scrypt(password, per-user salt) gives 64 bytes: the first half is the
 *    password verifier, the second half wraps the DEK;
 *  - a session is a random 32-byte token held only by the browser. The server
 *    stores SHA-256(token) and the DEK wrapped under HKDF(token); an access
 *    token (tokenKey), an OAuth authorization code, access token and refresh
 *    token (oauthKey) and a share link (linkKey) work the same way;
 *  - every user has an X25519 key pair; the private half is sealed with the
 *    DEK. Keys meant for another user (a board key, an organization key) are
 *    sealed to their public key (sealTo), so sharing never needs their DEK.
 *
 * So a stolen database decrypts nothing without a password or a live cookie.
 * Sealed values are AES-256-GCM: [format byte][12-byte IV][16-byte tag]
 * [ciphertext]. The additional data names the owner, the record type and the
 * record ids, so a ciphertext moved to another row or user fails to open.
 */
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  scrypt,
  type KeyObject,
} from 'node:crypto';

export interface ScryptCost {
  readonly N: number;
  readonly r: number;
  readonly p: number;
}

/** About 128 MiB and a few hundred ms per derivation. Stored per user, so it can be raised later. */
export const DEFAULT_SCRYPT: ScryptCost = { N: 2 ** 17, r: 8, p: 1 };

export const KEY_BYTES = 32;
export const SALT_BYTES = 16;
export const TOKEN_BYTES = 32;

const FORMAT = 1;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + IV_BYTES + TAG_BYTES;

export interface PasswordKeys {
  /** Stored, and compared on login. */
  readonly verifier: Buffer;
  /** Never stored: wraps the DEK. */
  readonly kek: Buffer;
}

export function derivePasswordKeys(password: string, salt: Uint8Array, cost: ScryptCost): Promise<PasswordKeys> {
  // The same password typed on two systems may arrive composed or decomposed.
  const normalised = password.normalize('NFC');
  // Node refuses a cost above `maxmem` (default 32 MiB); leave headroom over the 128*N*r it needs.
  const options = { N: cost.N, r: cost.r, p: cost.p, maxmem: 256 * cost.N * cost.r + (1 << 20) };
  return new Promise((resolve, reject) => {
    scrypt(normalised, salt, 2 * KEY_BYTES, options, (err, out) => {
      if (err) reject(err);
      else resolve({ verifier: out.subarray(0, KEY_BYTES), kek: out.subarray(KEY_BYTES) });
    });
  });
}

function aadBytes(aad: readonly string[]): Buffer {
  return Buffer.from(JSON.stringify(aad), 'utf8');
}

export function seal(key: Uint8Array, plaintext: Uint8Array, aad: readonly string[]): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  cipher.setAAD(aadBytes(aad));
  const body = cipher.update(plaintext);
  const rest = cipher.final();
  return Buffer.concat([Buffer.from([FORMAT]), iv, cipher.getAuthTag(), body, rest]);
}

/** Throws when the key or the additional data is wrong, or the value was altered. */
export function unseal(key: Uint8Array, sealed: Uint8Array, aad: readonly string[]): Buffer {
  if (sealed.length < HEADER_BYTES || sealed[0] !== FORMAT) throw new Error('Unknown ciphertext format.');
  const iv = sealed.subarray(1, 1 + IV_BYTES);
  const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: TAG_BYTES });
  decipher.setAAD(aadBytes(aad));
  decipher.setAuthTag(sealed.subarray(1 + IV_BYTES, HEADER_BYTES));
  const body = decipher.update(sealed.subarray(HEADER_BYTES));
  const rest = decipher.final();
  return rest.length === 0 ? body : Buffer.concat([body, rest]);
}

export function sha256(data: Uint8Array): Buffer {
  return createHash('sha256').update(data).digest();
}

/** The key that wraps the DEK for one session. Independent of the stored SHA-256 of the same token. */
export function sessionKey(token: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', token, new Uint8Array(0), 'quickwb session dek v1', KEY_BYTES));
}

/** A fresh record id (matches ID_PATTERN). */
export function randomId(): string {
  return randomBytes(16).toString('hex');
}

/** A fresh random key: a board key (BK) or an organization key (OK). */
export function newKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

/** The key a share link's token unwraps its board key with. */
export function linkKey(token: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', token, new Uint8Array(0), 'quickwb link board key v1', KEY_BYTES));
}

/** The key that wraps the DEK for one access token. */
export function tokenKey(secret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, new Uint8Array(0), 'quickwb access token dek v1', KEY_BYTES));
}

/** The key that wraps the DEK for one OAuth authorization code, access token or refresh token (oauth.ts). */
export function oauthKey(kind: 'code' | 'access' | 'refresh', secret: Uint8Array): Buffer {
  return Buffer.from(hkdfSync('sha256', secret, new Uint8Array(0), `quickwb oauth ${kind} dek v1`, KEY_BYTES));
}

// ---- X25519 (raw 32-byte keys; DER only to get them in and out of Node)

export const PUBLIC_KEY_BYTES = 32;
const SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const PKCS8_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SEAL_TO_INFO = 'quickwb sealed to v1';

export interface KeyPair {
  /** Raw, 32 bytes: stored in the clear. */
  readonly publicKey: Buffer;
  /** Raw, 32 bytes: only ever stored sealed. */
  readonly privateKey: Buffer;
}

function publicKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== PUBLIC_KEY_BYTES) throw new Error('Not an X25519 public key.');
  return createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
}

function privateKeyObject(raw: Uint8Array): KeyObject {
  if (raw.length !== KEY_BYTES) throw new Error('Not an X25519 private key.');
  return createPrivateKey({ key: Buffer.concat([PKCS8_PREFIX, raw]), format: 'der', type: 'pkcs8' });
}

function rawPublic(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: 'der', type: 'spki' }).subarray(SPKI_PREFIX.length));
}

function rawPrivate(key: KeyObject): Buffer {
  return Buffer.from(key.export({ format: 'der', type: 'pkcs8' }).subarray(PKCS8_PREFIX.length));
}

export function generateKeyPair(): KeyPair {
  const pair = generateKeyPairSync('x25519');
  return { publicKey: rawPublic(pair.publicKey), privateKey: rawPrivate(pair.privateKey) };
}

/** The public half of a raw private key. */
export function publicKeyOf(privateKey: Uint8Array): Buffer {
  return rawPublic(createPublicKey(privateKeyObject(privateKey)));
}

/** Both public keys go into the derivation, so a sealed value is bound to its sender and recipient keys. */
function sealToKey(privateKey: KeyObject, publicKey: KeyObject, ephemeral: Buffer, recipient: Buffer): Buffer {
  // Node refuses low-order points (an all-zero shared secret) by throwing.
  const shared = diffieHellman({ privateKey, publicKey });
  const info = Buffer.concat([Buffer.from(SEAL_TO_INFO, 'utf8'), ephemeral, recipient]);
  return Buffer.from(hkdfSync('sha256', shared, new Uint8Array(0), info, KEY_BYTES));
}

/**
 * Seals `plaintext` so that only the holder of the private key of `publicKey`
 * opens it: [ephemeral public key (32 bytes)][seal() of the plaintext].
 */
export function sealTo(publicKey: Uint8Array, plaintext: Uint8Array, aad: readonly string[]): Buffer {
  const recipient = Buffer.from(publicKey);
  const ephemeral = generateKeyPairSync('x25519');
  const ephemeralPublic = rawPublic(ephemeral.publicKey);
  const key = sealToKey(ephemeral.privateKey, publicKeyObject(recipient), ephemeralPublic, recipient);
  return Buffer.concat([ephemeralPublic, seal(key, plaintext, aad)]);
}

/** Throws when the key or the additional data is wrong, or the value was altered. */
export function openSealed(privateKey: Uint8Array, sealed: Uint8Array, aad: readonly string[]): Buffer {
  if (sealed.length < PUBLIC_KEY_BYTES + HEADER_BYTES) throw new Error('Unknown ciphertext format.');
  const ephemeralPublic = Buffer.from(sealed.subarray(0, PUBLIC_KEY_BYTES));
  const own = privateKeyObject(privateKey);
  const key = sealToKey(own, publicKeyObject(ephemeralPublic), ephemeralPublic, rawPublic(createPublicKey(own)));
  return unseal(key, sealed.subarray(PUBLIC_KEY_BYTES), aad);
}
