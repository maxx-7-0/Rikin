import { createHash, createHmac, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

const SCRYPT_N = 131072;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_MAXMEM = 256 * SCRYPT_N * SCRYPT_R;
const HASH_PREFIX = "scrypt$v2";

function deriveScrypt(
  secret: string,
  salt: Buffer,
  keylen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scryptCb(secret, salt, keylen, options, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(derivedKey);
    });
  });
}

/**
 * Hash a password or Admin PIN using Node's built-in scrypt
 * (16-byte random salt, N=131072, r=8, p=1, maxmem=256*131072*8).
 */
export async function hashSecret(secret: string): Promise<string> {
  const salt = randomBytes(16);
  const derived = await deriveScrypt(secret, salt, SCRYPT_KEYLEN, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return `${HASH_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derived.toString("hex")}`;
}

/**
 * Verify a password or Admin PIN against either:
 * - Current v2 scrypt format: scrypt$v2$N$r$p$saltHex$keyHex
 * - Legacy staff_users scrypt format: saltHex:keyHex (32-byte key, default N=16384)
 */
export async function verifySecret(secret: string, storedHash: string | null | undefined): Promise<boolean> {
  const trimmed = (storedHash || "").trim();
  if (!trimmed || !secret) return false;

  try {
    if (trimmed.startsWith(`${HASH_PREFIX}$`)) {
      const parts = trimmed.split("$");
      if (parts.length !== 7) return false;
      const n = Number(parts[2]);
      const r = Number(parts[3]);
      const p = Number(parts[4]);
      const saltHex = parts[5];
      const expectedHex = parts[6];
      if (!Number.isFinite(n) || !Number.isFinite(r) || !Number.isFinite(p) || !saltHex || !expectedHex) {
        return false;
      }
      const salt = Buffer.from(saltHex, "hex");
      const expected = Buffer.from(expectedHex, "hex");
      if (salt.length < 8 || expected.length < 16) return false;
      const candidate = await deriveScrypt(secret, salt, expected.length, {
        N: n,
        r,
        p,
        maxmem: Math.max(SCRYPT_MAXMEM, 256 * n * r),
      });
      if (candidate.length !== expected.length) return false;
      return timingSafeEqual(candidate, expected);
    }

    // Legacy `saltHex:derivedHex` format from staff_users
    const legacyParts = trimmed.split(":");
    if (legacyParts.length === 2 && legacyParts[0] && legacyParts[1]) {
      const salt = legacyParts[0];
      const expected = Buffer.from(legacyParts[1], "hex");
      const candidate = await new Promise<Buffer>((resolve, reject) => {
        scryptCb(secret, salt, expected.length, (err, derivedKey) => {
          if (err) reject(err);
          else resolve(derivedKey);
        });
      });
      if (candidate.length !== expected.length) return false;
      return timingSafeEqual(candidate, expected);
    }
  } catch {
    return false;
  }
  return false;
}

export function generateSessionToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString("base64url");
  return { rawToken, tokenHash: sha256Hex(rawToken) };
}

export function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

export function constantTimeStringEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

const TEMP_PW_UPPER = "ABCDEFGHJKLMNPQRSTUVWXYZ";
const TEMP_PW_LOWER = "abcdefghijkmnpqrstuvwxyz";
const TEMP_PW_DIGITS = "23456789";
const TEMP_PW_ALL = `${TEMP_PW_UPPER}${TEMP_PW_LOWER}${TEMP_PW_DIGITS}`;

/**
 * Generates a cryptographically random temporary password (default 12 chars)
 * using an unambiguous alphabet (excludes 0/O/o and 1/l/I) and guarantees
 * at least one uppercase letter, lowercase letter, and digit.
 */
export function generateTemporaryPassword(length = 12): string {
  const size = Math.max(8, Math.floor(length));
  const chars: string[] = [
    TEMP_PW_UPPER[randomInt(TEMP_PW_UPPER.length)],
    TEMP_PW_LOWER[randomInt(TEMP_PW_LOWER.length)],
    TEMP_PW_DIGITS[randomInt(TEMP_PW_DIGITS.length)],
  ];
  while (chars.length < size) {
    chars.push(TEMP_PW_ALL[randomInt(TEMP_PW_ALL.length)]);
  }
  for (let i = chars.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

/**
 * Generates a 256-bit cryptographically random password reset token (base64url)
 * alongside its SHA-256 hex digest for storage.
 */
export function generatePasswordResetToken(): { rawToken: string; tokenHash: string } {
  const rawToken = randomBytes(32).toString("base64url");
  return { rawToken, tokenHash: sha256Hex(rawToken) };
}

// ── RFC 6238 TOTP (HMAC-SHA1, 30-second step, 6 digits) & Backup Codes ──

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP: Record<string, number> = Object.fromEntries(
  BASE32_ALPHABET.split("").map((ch, idx) => [ch, idx]),
);

export function base32Encode(buf: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = "";
  for (const byte of buf) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return output;
}

export function base32Decode(input: string): Buffer {
  const cleaned = input.toUpperCase().replace(/[\s=-]+/g, "");
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const ch of cleaned) {
    const idx = BASE32_LOOKUP[ch];
    if (idx === undefined) {
      throw new Error("Invalid Base32 character");
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

export function generateTotpSecret(byteLength = 20): string {
  return base32Encode(randomBytes(Math.max(16, byteLength)));
}

export function generateTotpCode(base32Secret: string, timeStep?: number): string {
  const step = timeStep ?? Math.floor(Date.now() / 1000 / 30);
  const key = base32Decode(base32Secret);
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(step));
  const hmac = createHmac("sha1", key).update(counter).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    ((hmac[offset] & 0x7f) << 24) |
    ((hmac[offset + 1] & 0xff) << 16) |
    ((hmac[offset + 2] & 0xff) << 8) |
    (hmac[offset + 3] & 0xff);
  return String(binary % 1_000_000).padStart(6, "0");
}

export function verifyTotpCode(params: {
  base32Secret: string;
  code: string;
  window?: number;
  lastUsedStep?: number | null;
  nowMs?: number;
}): { valid: boolean; matchedStep: number | null } {
  const cleaned = (params.code || "").replace(/[\s-]+/g, "");
  if (!/^\d{6}$/.test(cleaned)) {
    return { valid: false, matchedStep: null };
  }
  const windowSize = params.window ?? 1;
  const currentStep = Math.floor((params.nowMs ?? Date.now()) / 1000 / 30);
  try {
    for (let delta = -windowSize; delta <= windowSize; delta++) {
      const candidateStep = currentStep + delta;
      if (candidateStep < 0) continue;
      if (params.lastUsedStep != null && candidateStep <= params.lastUsedStep) {
        continue;
      }
      const expected = generateTotpCode(params.base32Secret, candidateStep);
      if (constantTimeStringEqual(cleaned, expected)) {
        return { valid: true, matchedStep: candidateStep };
      }
    }
  } catch {
    return { valid: false, matchedStep: null };
  }
  return { valid: false, matchedStep: null };
}

export function buildTotpOtpAuthUri(params: {
  issuer: string;
  accountName: string;
  base32Secret: string;
}): string {
  const issuer = (params.issuer || "Rikin").trim() || "Rikin";
  const account = (params.accountName || "user").trim() || "user";
  const label = `${encodeURIComponent(issuer)}:${encodeURIComponent(account)}`;
  const qs = new URLSearchParams({
    secret: params.base32Secret,
    issuer,
    algorithm: "SHA1",
    digits: "6",
    period: "30",
  });
  return `otpauth://totp/${label}?${qs.toString()}`;
}

const BACKUP_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

export function normalizeBackupCode(raw: string): string {
  return (raw || "").toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function generateBackupCodes(
  count = 8,
): Array<{ plaintext: string; salt: string; hash: string }> {
  const codes: Array<{ plaintext: string; salt: string; hash: string }> = [];
  for (let i = 0; i < count; i++) {
    let raw = "";
    for (let j = 0; j < 10; j++) {
      raw += BACKUP_CODE_ALPHABET[randomInt(BACKUP_CODE_ALPHABET.length)];
    }
    const plaintext = `${raw.slice(0, 5)}-${raw.slice(5)}`;
    const salt = randomBytes(16).toString("hex");
    const hash = sha256Hex(`${salt}:${raw}`);
    codes.push({ plaintext, salt, hash });
  }
  return codes;
}

export function verifyBackupCodeHash(rawCode: string, salt: string, storedHash: string): boolean {
  const normalized = normalizeBackupCode(rawCode);
  if (normalized.length < 8) return false;
  const candidate = sha256Hex(`${salt}:${normalized}`);
  return constantTimeStringEqual(candidate, storedHash);
}


