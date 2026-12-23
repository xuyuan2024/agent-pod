export function truncateUtf8ByBytes(text, maxBytes) {
  const str = String(text || '');
  if (maxBytes <= 0) return { text: '', truncated: str.length > 0 };
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) {
    return { text: str, truncated: false };
  }
  const buf = Buffer.from(str, 'utf8');
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end -= 1;
  }
  return { text: buf.subarray(0, end).toString('utf8'), truncated: true };
}
