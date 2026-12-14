import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync, lstatSync } from 'node:fs';

const HEX_RE = /^[0-9a-f]+$/i;

export function loadOrCreateSecret(filePath, bytes = 32) {
  const expectedHexLen = bytes * 2;
  if (existsSync(filePath)) {
    const st = lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`SECURITY_ERROR: Secret path is not a regular non-symlink file: ${filePath}`);
    }
    if ((st.mode & 0o077) !== 0) {
      chmodSync(filePath, 0o600);
    }
    const existing = readFileSync(filePath, 'utf8').trim();
    if (existing.length === expectedHexLen && HEX_RE.test(existing)) {
      return existing.toLowerCase();
    }
  }
  const secret = randomBytes(bytes).toString('hex');
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  writeFileSync(tmp, secret + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
  chmodSync(filePath, 0o600);
  return secret;
}

export function verifySecretConstantTime(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || a.length === 0) return false;
  return timingSafeEqual(a, b);
}

export function canonicalJson(value) {
  if (value === undefined) {
    return 'null';
  }
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  const keys = Object.keys(value)
    .filter((k) => value[k] !== undefined)
    .sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function computeTicketArgsHash(rawArgs) {
  const clean = {};
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    for (const [k, v] of Object.entries(rawArgs)) {
      if (k === '_pod_ticket' || v === undefined) continue;
      clean[k] = v;
    }
  }
  return sha256Hex(canonicalJson(clean));
}

export function hmacSha256Hex(secretHex, payloadObj) {
  if (typeof secretHex !== 'string' || secretHex.length < 32 || secretHex.length % 2 !== 0 || !HEX_RE.test(secretHex)) {
    throw new Error('Invalid HMAC hex key');
  }
  return createHmac('sha256', Buffer.from(secretHex, 'hex'))
    .update(canonicalJson(payloadObj))
    .digest('hex');
}

export function signSupervisorReceipt(secretHex, receiptPayload) {
  const { hmac: _ignored, ...unsigned } = receiptPayload;
  const mac = hmacSha256Hex(secretHex, unsigned);
  return { ...unsigned, hmac: mac };
}

export function verifySupervisorReceipt(secretHex, receiptPayload) {
  if (!receiptPayload || typeof receiptPayload !== 'object' || typeof receiptPayload.hmac !== 'string') {
    return false;
  }
  const { hmac, ...unsigned } = receiptPayload;
  const expected = hmacSha256Hex(secretHex, unsigned);
  return verifySecretConstantTime(hmac, expected);
}
