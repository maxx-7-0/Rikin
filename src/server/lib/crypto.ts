import { createHash, randomBytes, randomInt, scrypt as scryptCb, timingSafeEqual } from "node:crypto";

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

