import { describe, expect, it } from 'vitest';
import { looksLikeMp4, readMp4 } from '../videoHeader';
import { mp4 } from './mp4Fixture';

describe('readMp4', () => {
  it('reads the picture size, fast start and H.264 of a web-ready MP4', () => {
    expect(readMp4(mp4())).toEqual({ width: 1280, height: 720, fastStart: true, h264: true });
  });

  it('tells a file whose movie box comes after the media data (no fast start)', () => {
    expect(readMp4(mp4({ moovLast: true }))?.fastStart).toBe(false);
  });

  it('tells a video that is not H.264', () => {
    expect(readMp4(mp4({ format: 'hvc1' }))?.h264).toBe(false);
    expect(readMp4(mp4({ format: 'avc3' }))?.h264).toBe(true);
  });

  it('reads a version 1 track header and a 64-bit media box', () => {
    expect(readMp4(mp4({ tkhdVersion: 1, width: 1920, height: 1080 }))).toMatchObject({ width: 1920, height: 1080 });
    expect(readMp4(mp4({ largeMdat: true }))).toMatchObject({ width: 1280, height: 720 });
  });

  it('accepts the MP4 family brands and refuses others, QuickTime among them', () => {
    for (const brand of ['isom', 'iso6', 'mp42', 'avc1', 'M4V ', 'M4VP', 'MSNV', 'dash']) expect(readMp4(mp4({ brand }))).not.toBeNull();
    expect(readMp4(mp4({ brand: 'qt  ' }))).toBeNull();
  });

  it('reads the size from the sample entry when the track header says 0', () => {
    expect(readMp4(mp4({ width: 0, height: 0, entrySize: [640, 360] }))).toMatchObject({ width: 640, height: 360 });
  });

  it('ignores a few padding bytes after the last box, never a cut box', () => {
    expect(readMp4(mp4({ trailing: 4 }))).toMatchObject({ width: 1280 });
    expect(readMp4(mp4({ trailing: 12 }))).toBeNull();
  });

  it('refuses a file with sound only, a picture of no size, a cut file and what is no MP4', () => {
    expect(readMp4(mp4({ handler: 'soun' }))).toBeNull();
    expect(readMp4(mp4({ width: 0, entrySize: [0, 0] }))).toBeNull();
    const whole = mp4();
    expect(readMp4(whole.subarray(0, whole.byteLength - 10))).toBeNull();
    expect(readMp4(new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>'))).toBeNull();
    expect(readMp4(new Uint8Array(0))).toBeNull();
  });

  it('looksLikeMp4 only reads the first box type', () => {
    expect(looksLikeMp4(mp4({ handler: 'soun' }))).toBe(true);
    expect(looksLikeMp4(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe(false);
  });
});
