// A hand-built MP4 container for the tests of ../videoHeader.ts and the upload: the boxes a browser
// and the check read (ftyp, moov with one track, mdat), no real media. Options vary one fact at a time.

export interface Mp4Options {
  brand?: string;
  /** The movie box after the media data (no "fast start"). */
  moovLast?: boolean;
  /** The track's handler: `vide` for a picture track, `soun` for sound only. */
  handler?: string;
  /** The first sample entry's format: `avc1` is H.264, `hvc1` is H.265. */
  format?: string;
  width?: number;
  height?: number;
  /** A version 1 track header (64-bit times). */
  tkhdVersion?: 0 | 1;
  /** Bytes of media data. */
  mediaBytes?: number;
  /** Write the media box with a 64-bit size. */
  largeMdat?: boolean;
  /** The picture size the sample entry states (the track header's is `width` and `height`). */
  entrySize?: [number, number];
  /** Bytes after the last box. */
  trailing?: number;
}

function u32(n: number): number[] {
  return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
}

function ascii(text: string): number[] {
  return [...text].map((c) => c.charCodeAt(0));
}

function box(type: string, payload: number[]): number[] {
  return [...u32(payload.length + 8), ...ascii(type), ...payload];
}

export function mp4(options: Mp4Options = {}): Uint8Array {
  const { brand = 'isom', moovLast = false, handler = 'vide', format = 'avc1', width = 1280, height = 720, tkhdVersion = 0, mediaBytes = 64, largeMdat = false, entrySize = [width, height], trailing = 0 } = options;
  // The major brand and the same one as the only compatible brand, so a test of the brand sees just it.
  const ftyp = box('ftyp', [...ascii(brand), ...u32(512), ...ascii(brand)]);
  const times = tkhdVersion === 1 ? new Array(32).fill(0) : new Array(20).fill(0);
  const tkhd = box('tkhd', [tkhdVersion, 0, 0, 3, ...times, ...new Array(8 + 2 + 2 + 2 + 2 + 36).fill(0), ...u32(width * 65536), ...u32(height * 65536)]);
  const hdlr = box('hdlr', [0, 0, 0, 0, ...u32(0), ...ascii(handler), ...new Array(12).fill(0), 0]);
  // A visual sample entry: reserved (6), data reference index (2), pre-defined and reserved (16), width, height (2 each), the rest.
  const entry = box(format, [...new Array(24).fill(0), entrySize[0] >> 8, entrySize[0] & 255, entrySize[1] >> 8, entrySize[1] & 255, ...new Array(50).fill(0)]);
  const stsd = box('stsd', [0, 0, 0, 0, ...u32(1), ...entry]);
  const mdia = box('mdia', [...hdlr, ...box('minf', box('stbl', stsd))]);
  const moov = box('moov', box('trak', [...tkhd, ...mdia]));
  const data = new Array(mediaBytes).fill(7);
  const mdat = largeMdat ? [...u32(1), ...ascii('mdat'), ...u32(0), ...u32(mediaBytes + 16), ...data] : box('mdat', data);
  return new Uint8Array([...ftyp, ...(moovLast ? [...mdat, ...moov] : [...moov, ...mdat]), ...new Array(trailing).fill(255)]);
}
