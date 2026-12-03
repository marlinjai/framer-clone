// src/lib/site/videoHeader.ts
//
// What an uploaded video is, read from its bytes (plan docs/plans/2026-12-03-site-video-files.md).
// PURE. Only MP4 is accepted: the one container every browser plays in a <video> element. The
// check walks the file's top-level boxes (ISO base media file format) and the movie box's tracks:
//   - `ftyp` first, with an MP4 family brand (isom, iso2 to iso9, mp41, mp42, avc1, M4V, dash);
//   - a movie box (`moov`) with a video track (`hdlr` of type `vide`) whose track header (`tkhd`)
//     gives the picture size;
//   - whether the movie box comes before the media data (`mdat`), so playback can start before the
//     whole file has arrived ("fast start"), and whether the video is H.264 (`avc1`/`avc3`), which
//     every browser decodes. Both only warn: the file still plays.
// Nothing here decodes media: a damaged stream inside a well-formed container plays as far as it can.

export type SiteVideoContentType = 'video/mp4';

export interface VideoFacts {
  width: number;
  height: number;
  /** The movie box comes before the media data, so playback can start while the file loads. */
  fastStart: boolean;
  /** The first video track is H.264. */
  h264: boolean;
}

const BRANDS = /^(?:isom|iso[2-9]|mp41|mp42|avc1|M4V |dash)$/;

interface Box {
  type: string;
  /** Start of the payload, after the header. */
  start: number;
  end: number;
}

function fourCC(bytes: Uint8Array, at: number): string {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function u32(bytes: Uint8Array, at: number): number {
  return ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
}

/** The boxes between `from` and `to`, or null when a size runs past the end (a damaged or cut file). */
function boxes(bytes: Uint8Array, from: number, to: number): Box[] | null {
  const found: Box[] = [];
  let at = from;
  while (at + 8 <= to) {
    let size = u32(bytes, at);
    const type = fourCC(bytes, at + 4);
    let header = 8;
    if (size === 1) {
      if (at + 16 > to) return null;
      // A 64-bit size. Files this check accepts are far below 4 GB, so the high word must be 0.
      if (u32(bytes, at + 8) !== 0) return null;
      size = u32(bytes, at + 12);
      header = 16;
    } else if (size === 0) {
      size = to - at;
    }
    if (size < header || at + size > to) return null;
    found.push({ type, start: at + header, end: at + size });
    at += size;
  }
  return at === to ? found : null;
}

/** The facts of an MP4 file, or null when the bytes are not one this check can read. */
export function readMp4(bytes: Uint8Array): VideoFacts | null {
  if (bytes.byteLength < 16 || fourCC(bytes, 4) !== 'ftyp') return null;
  const top = boxes(bytes, 0, bytes.byteLength);
  if (!top || top[0]?.type !== 'ftyp') return null;
  const ftyp = top[0];
  const brands = [ftyp.start];
  for (let at = ftyp.start + 8; at + 4 <= ftyp.end; at += 4) brands.push(at);
  if (!brands.some((at) => BRANDS.test(fourCC(bytes, at)))) return null;

  const moovIndex = top.findIndex((b) => b.type === 'moov');
  if (moovIndex < 0) return null;
  const mdatIndex = top.findIndex((b) => b.type === 'mdat');
  const moov = top[moovIndex];

  const tracks = boxes(bytes, moov.start, moov.end)?.filter((b) => b.type === 'trak') ?? [];
  for (const trak of tracks) {
    const parts = boxes(bytes, trak.start, trak.end);
    if (!parts) return null;
    const tkhd = parts.find((b) => b.type === 'tkhd');
    const mdia = parts.find((b) => b.type === 'mdia');
    if (!tkhd || !mdia) continue;
    const media = boxes(bytes, mdia.start, mdia.end);
    if (!media) return null;
    const hdlr = media.find((b) => b.type === 'hdlr');
    // hdlr: version and flags (4), pre_defined (4), handler type (4).
    if (!hdlr || hdlr.end - hdlr.start < 12 || fourCC(bytes, hdlr.start + 8) !== 'vide') continue;
    // tkhd: the width and height are 16.16 fixed point after 76 (version 0) or 88 (version 1) bytes.
    const offset = bytes[tkhd.start] === 1 ? 88 : 76;
    if (tkhd.end - tkhd.start < offset + 8) return null;
    const width = Math.round(u32(bytes, tkhd.start + offset) / 65536);
    const height = Math.round(u32(bytes, tkhd.start + offset + 4) / 65536);
    if (width < 1 || height < 1) return null;
    return { width, height, fastStart: mdatIndex < 0 || moovIndex < mdatIndex, h264: sampleEntryOf(bytes, media) };
  }
  return null;
}

/** True when the track's first sample entry (`stsd`) is H.264. */
function sampleEntryOf(bytes: Uint8Array, media: Box[]): boolean {
  let level: Box[] | null = media;
  for (const name of ['minf', 'stbl']) {
    const box: Box | undefined = level?.find((b) => b.type === name);
    if (!box) return false;
    level = boxes(bytes, box.start, box.end);
  }
  const stsd = level?.find((b) => b.type === 'stsd');
  // stsd: version and flags (4), entry count (4), then the first entry: size (4), format (4).
  if (!stsd || stsd.end - stsd.start < 16) return false;
  const format = fourCC(bytes, stsd.start + 12);
  return format === 'avc1' || format === 'avc3';
}

/** True when the bytes start like an MP4 file (an `ftyp` box), whatever else they hold. */
export function looksLikeMp4(bytes: Uint8Array): boolean {
  return bytes.byteLength >= 12 && fourCC(bytes, 4) === 'ftyp';
}
