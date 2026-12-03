import { describe, expect, it } from 'vitest';
import { parseByteRange, siteFileResponse } from '../siteFileResponse';

const BYTES = new Uint8Array(Array.from({ length: 100 }, (_, i) => i));
const HEADERS = { 'content-type': 'video/mp4', etag: '"abc"' };
const ask = (headers: Record<string, string>) => siteFileResponse(new Request('https://x.test/f', { headers }), BYTES, HEADERS);

describe('parseByteRange', () => {
  it('reads a closed, an open-ended and a suffix range', () => {
    expect(parseByteRange('bytes=0-9', 100)).toEqual({ start: 0, end: 9 });
    expect(parseByteRange('bytes=90-', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-10', 100)).toEqual({ start: 90, end: 99 });
    expect(parseByteRange('bytes=-1000', 100)).toEqual({ start: 0, end: 99 });
    expect(parseByteRange('bytes=50-5000', 100)).toEqual({ start: 50, end: 99 });
  });

  it('answers unsatisfiable past the end or for an empty suffix, and ignores what it cannot honour', () => {
    expect(parseByteRange('bytes=100-', 100)).toBe('unsatisfiable');
    expect(parseByteRange('bytes=-0', 100)).toBe('unsatisfiable');
    for (const header of [null, '', 'bytes=-', 'bytes=9-1', 'items=0-1', 'bytes=0-1,5-6', 'bytes= 0-1x']) {
      expect(parseByteRange(header, 100)).toBeNull();
    }
  });
});

describe('siteFileResponse', () => {
  it('answers the whole file with Accept-Ranges when no range is asked', async () => {
    const res = ask({});
    expect(res.status).toBe(200);
    expect(res.headers.get('accept-ranges')).toBe('bytes');
    expect(res.headers.get('content-length')).toBe('100');
    expect(new Uint8Array(await res.arrayBuffer())).toEqual(BYTES);
  });

  it('answers a range with 206, Content-Range and only those bytes', async () => {
    const res = ask({ range: 'bytes=10-19' });
    expect(res.status).toBe(206);
    expect(res.headers.get('content-range')).toBe('bytes 10-19/100');
    expect(res.headers.get('content-length')).toBe('10');
    expect(res.headers.get('content-type')).toBe('video/mp4');
    expect([...new Uint8Array(await res.arrayBuffer())]).toEqual([10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });

  it('answers 416 with the length for a range past the end', () => {
    const res = ask({ range: 'bytes=200-' });
    expect(res.status).toBe(416);
    expect(res.headers.get('content-range')).toBe('bytes */100');
  });

  it('sends the whole file when If-Range names another version, and the range when it names this one', () => {
    expect(ask({ range: 'bytes=0-1', 'if-range': '"old"' }).status).toBe(200);
    expect(ask({ range: 'bytes=0-1', 'if-range': '"abc"' }).status).toBe(206);
  });
});
