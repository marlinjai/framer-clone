// src/server/sites/siteFileResponse.ts
//
// The answer with a stored site file's bytes (src/server/sites/siteImages.ts), whole or a byte range of it
// (plan docs/plans/2026-12-03-site-video-files.md). A video element asks for ranges: Safari plays a video
// only from a server that answers them with 206, and every browser seeks with them. One range per request
// is answered; a request for several gets the whole file (allowed by RFC 9110, section 14.2), as does one
// whose `If-Range` names another version. A range outside the file answers 416 with the file's length.
// PURE apart from building the Response: the caller has already decided that the bytes may be served.

export type ByteRange = { start: number; end: number } | 'unsatisfiable' | null;

/**
 * The single range a `Range` header asks for, in a file of `size` bytes: inclusive `start` and `end`,
 * `'unsatisfiable'` when it asks for nothing the file has, or null when it should be ignored (absent,
 * malformed, another unit, several ranges).
 */
export function parseByteRange(header: string | null, size: number): ByteRange {
  if (!header) return null;
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || (match[1] === '' && match[2] === '')) return null;
  if (match[1] === '') {
    // A suffix: the last n bytes.
    const length = Number(match[2]);
    if (!Number.isSafeInteger(length) || length === 0 || size === 0) return 'unsatisfiable';
    return { start: Math.max(0, size - length), end: size - 1 };
  }
  const start = Number(match[1]);
  const end = match[2] === '' ? Number.MAX_SAFE_INTEGER : Number(match[2]);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start) return null;
  if (start >= size) return 'unsatisfiable';
  return { start, end: Math.min(end, size - 1) };
}

/** True when `If-Range` is absent or names this version (an ETag; a date never matches, so it sends the whole file). */
function rangeStillApplies(ifRange: string | null, etag: string): boolean {
  return ifRange === null || ifRange.trim() === etag;
}

/**
 * The response with the bytes: 206 with the asked range, 416, or 200 with all of them. `headers` are
 * the file's own (type, caching, ETag, policy); this adds the length and `Accept-Ranges`.
 */
export function siteFileResponse(request: Request, bytes: Uint8Array, headers: Record<string, string>): Response {
  const size = bytes.byteLength;
  const base = { ...headers, 'accept-ranges': 'bytes' };
  const range = rangeStillApplies(request.headers.get('if-range'), headers.etag ?? '')
    ? parseByteRange(request.headers.get('range'), size)
    : null;
  if (range === 'unsatisfiable') {
    return new Response(null, { status: 416, headers: { ...base, 'content-range': `bytes */${size}`, 'content-length': '0' } });
  }
  if (range) {
    const part = bytes.subarray(range.start, range.end + 1);
    return new Response(Buffer.from(part), {
      status: 206,
      headers: { ...base, 'content-range': `bytes ${range.start}-${range.end}/${size}`, 'content-length': String(part.byteLength) },
    });
  }
  return new Response(Buffer.from(bytes), { status: 200, headers: { ...base, 'content-length': String(size) } });
}
