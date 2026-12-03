import { describe, expect, it } from 'vitest';
import {
  MAX_SITE_VIDEO_BYTES,
  checkSiteImage,
  editorSiteFileUrl,
  editorSiteImageUrl,
  isSiteImagePath,
  isSiteVideoPath,
  maxSiteFileBytes,
  namedSiteImages,
  parseSiteFilePath,
  parseSiteImagePath,
  siteImagePath,
  siteImageWarnings,
  siteVideoWarnings,
  tooLargeProblem,
} from '../siteImages';
import { normalizeSiteSettings, validateSiteSettings } from '../siteSettings';
import { elementSiteFilePaths } from '../elementSiteFiles';
import { mp4 } from './mp4Fixture';

const SHA = 'b'.repeat(64);
const VIDEO = `/site-images/${SHA}.mp4`;
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, 0, 0, 0, 64, 0, 0, 0, 36, 8, 6, 0, 0, 0]);

describe('a video is a stored file, never a picture', () => {
  it('has its own path, which the picture paths refuse', () => {
    expect(siteImagePath(SHA, 'video/mp4')).toBe(VIDEO);
    expect(parseSiteFilePath(VIDEO)).toEqual({ sha256: SHA, contentType: 'video/mp4' });
    expect(isSiteVideoPath(VIDEO)).toBe(true);
    expect(parseSiteImagePath(VIDEO)).toBeNull();
    expect(isSiteImagePath(VIDEO)).toBe(false);
    expect(isSiteVideoPath(`/site-images/${SHA}.png`)).toBe(false);
    expect(parseSiteFilePath(`/site-images/${SHA}.mov`)).toBeNull();
  });

  it('cannot be a favicon or a sharing image', () => {
    const settings = validateSiteSettings(normalizeSiteSettings({ faviconUrl: VIDEO, ogImageUrl: VIDEO }));
    expect(settings.faviconUrl).toBeDefined();
    expect(settings.ogImageUrl).toBeDefined();
  });

  it('is named like a picture where a save checks what the site stores', () => {
    expect([...namedSiteImages(undefined, [VIDEO]).keys()]).toEqual([SHA]);
  });

  it('has an editor address, which the picture-only one does not give', () => {
    expect(editorSiteFileUrl('p1', VIDEO)).toBe(`/api/projects/p1/images/${SHA}`);
    expect(editorSiteImageUrl('p1', VIDEO)).toBeNull();
  });
});

describe('checkSiteImage for kind video', () => {
  it('accepts an MP4 with a picture track and reads its size', () => {
    expect(checkSiteImage(mp4({ width: 1920, height: 1080 }), 'video')).toEqual({ ok: true, contentType: 'video/mp4', width: 1920, height: 1080 });
  });

  it('refuses a picture, sound only and a file over the video limit, each with the way forward', () => {
    const picture = checkSiteImage(PNG, 'video');
    expect(picture.ok).toBe(false);
    if (!picture.ok) expect(picture.problem).toMatchObject({ code: 'unsupported_image_type', status: 415 });
    const sound = checkSiteImage(mp4({ handler: 'soun' }), 'video');
    expect(sound.ok).toBe(false);
    if (!sound.ok) expect(sound.problem).toMatchObject({ code: 'image_invalid', status: 422 });
    const big = checkSiteImage(mp4({ mediaBytes: MAX_SITE_VIDEO_BYTES }), 'video');
    expect(big.ok).toBe(false);
    if (!big.ok) expect(big.problem).toMatchObject({ code: 'image_too_large', status: 413 });
    if (!big.ok) expect(big.problem.message).toContain('4.0 MB');
  });

  it('refuses a video over 8000 pixels with the way forward (the database holds no more)', () => {
    const huge = checkSiteImage(mp4({ width: 8192, height: 4320 }), 'video');
    expect(huge.ok).toBe(false);
    if (!huge.ok) expect(huge.problem).toMatchObject({ code: 'image_invalid', status: 422 });
    if (!huge.ok) expect(huge.problem.message).toContain('4K');
  });

  it('refuses a video for every picture kind', () => {
    for (const kind of ['favicon', 'sharing', 'scene', 'poster'] as const) {
      const result = checkSiteImage(mp4(), kind);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.problem.code).toBe('unsupported_image_type');
    }
  });

  it('takes a picture as a poster without shape warnings', () => {
    const poster = checkSiteImage(PNG, 'poster');
    expect(poster.ok).toBe(true);
    expect(siteImageWarnings('poster', { width: 64, height: 36 })).toEqual([]);
  });

  it('has a larger limit than a picture, and says so', () => {
    expect(maxSiteFileBytes('video')).toBe(MAX_SITE_VIDEO_BYTES);
    expect(maxSiteFileBytes('poster')).toBe(2 * 1024 * 1024);
    expect(tooLargeProblem(undefined, 'video').message).toContain('a video may have at most 4.0 MB');
  });
});

describe('siteVideoWarnings', () => {
  it('is quiet for a web-ready file and names fast start and H.264 otherwise', () => {
    expect(siteVideoWarnings(mp4())).toEqual([]);
    expect(siteVideoWarnings(mp4({ moovLast: true }))[0]).toContain('fast start');
    expect(siteVideoWarnings(mp4({ format: 'hvc1' }))[0]).toContain('H.264');
  });
});

describe('elementSiteFilePaths', () => {
  it("finds the stored files an element names in src and poster, anywhere in a page or a component's nodes", () => {
    const poster = `/site-images/${'c'.repeat(64)}.webp`;
    const page = {
      appComponentTree: {
        type: 'div',
        props: {},
        children: [
          { type: 'video', props: { src: VIDEO, poster, controls: true }, children: [] },
          { type: 'img', props: { src: 'https://images.unsplash.com/x.jpg' }, children: [] },
          { type: 'p', props: { children: VIDEO }, children: [] },
        ],
      },
      canvasNodes: { a: { type: 'video', props: { src: VIDEO }, children: [] } },
    };
    expect(elementSiteFilePaths(page).sort()).toEqual([VIDEO, poster].sort());
    expect(elementSiteFilePaths({ type: 'video', props: { src: 'data:video/mp4;base64,AAAA' }, children: [] })).toEqual([]);
  });
});
