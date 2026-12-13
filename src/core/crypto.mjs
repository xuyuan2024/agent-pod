import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync, chmodSync, renameSync } from 'node:fs';

export function loadOrCreateSecret(filePath, bytes = 32) {
  if (existsSync(filePath)) {
    const existing = readFileSync(filePath, 'utf8').trim();
    if (existing.length >= bytes * 2) {
      try { chmodSync(filePath, 0o600); } catch {}
      return existing;
    }
  }
  const secret = randomBytes(bytes).toString('hex');
  const tmp = `${filePath}.tmp.${process.pid}`;
  writeFileSync(tmp, secret + '\n', { mode: 0o600 });
  renameSync(tmp, filePath);
  try { chmodSync(filePath, 0o600); } catch {}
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
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return '[' + value.map((v) => canonicalJson(v)).join(',') + ']';
  }
  const keys = Object.keys(value).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonicalJson(value[k])).join(',') + '}';
}

export function sha256Hex(input) {
  return createHash('sha256').update(input).digest('hex');
}

export function hmacSha256Hex(secretHex, payloadObj) {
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
