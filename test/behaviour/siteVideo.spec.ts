// A page's video stored with its site (docs/plans/2026-12-03-site-video-files.md) as a visitor gets it: a real build,
// the real `(site)/[...slug]` route and `/site-images/<sha256>.mp4`, a real Postgres, real Chromium and WebKit. The
// browsers ask for byte ranges themselves (Safari plays nothing from a server that does not answer them), play the
// file, seek in it, and the raw answers are checked too. The fixture is a 2 second H.264 clip with fast start.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, webkit, type Browser, type BrowserType } from 'playwright';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEFAULT_VIEWPORTS } from '@/lib/canvas/defaultViewports';
import { getPrismaClient } from '@/server/db';
import { getSiteRepository, type TenantScope } from '@/server/sites';
import { storeSiteImage } from '@/server/sites/siteImages';
import { behaviourEngines } from './engines';

const SCOPE: TenantScope = {
  workspaceId: `ws_video_${randomUUID().slice(0, 8)}`,
  tenantGroupId: '018f9c10-0000-7000-8000-0000000051c5',
};

const CLIP = new Uint8Array(fs.readFileSync(path.join(__dirname, 'fixtures/site-video.mp4')));
const SHA = createHash('sha256').update(CLIP).digest('hex');
const PATH = `/site-images/${SHA}.mp4`;

const frames = Object.fromEntries(
  DEFAULT_VIEWPORTS.map((v) => [
    v.label.toLowerCase(),
    { id: v.label.toLowerCase(), type: 'div', componentType: 'host', canvasNodeType: 'viewport', breakpointId: v.label.toLowerCase(), breakpointMinWidth: v.minWidth, label: v.label, viewportWidth: v.width, viewportHeight: v.height, props: {}, children: [] },
  ]),
);

function project(siteId: string, src?: string) {
  const film = src
    ? [{ id: 'film', type: 'video', componentType: 'host', props: { src, controls: true, muted: true, playsInline: true, preload: 'auto', 'aria-label': 'A test clip' }, children: [] }]
    : [];
  return {
    id: siteId,
    metadata: { title: 'Video', description: '', createdAt: 1, updatedAt: 2 },
    pages: {
      home: {
        id: 'home',
        slug: '',
        metadata: { title: 'Home' },
        appComponentTree: { id: 'root-home', type: 'div', componentType: 'host', props: {}, children: [{ id: 'h', type: 'h1', componentType: 'host', props: { children: 'Watch' }, children: [] }, ...film] },
        canvasNodes: frames,
      },
    },
  } as never;
}

let origin = '';

beforeAll(async () => {
  const repo = getSiteRepository();
  const siteId = randomUUID();
  const saved = await repo.saveProject(SCOPE, project(siteId));
  const { image } = await storeSiteImage({ id: siteId, ...SCOPE }, CLIP, 'video', 'behaviour');
  expect(image.path).toBe(PATH);
  await repo.publishProject(SCOPE, project(siteId, PATH), { expectedVersion: saved.version });
  const { subdomain } = await repo.ensureSiteDomain(SCOPE, siteId);
  origin = `http://${subdomain}.sites.localhost:${process.env.BEHAVIOUR_PORT}`;
});

afterAll(async () => {
  await getPrismaClient().$disconnect();
});

describe('the stored file over HTTP', () => {
  it('answers whole, a range, a suffix, past the end and a revalidation', async () => {
    const at = `${origin}${PATH}`;
    const whole = await fetch(at);
    expect(whole.status).toBe(200);
    expect(whole.headers.get('content-type')).toBe('video/mp4');
    expect(whole.headers.get('accept-ranges')).toBe('bytes');
    expect(new Uint8Array(await whole.arrayBuffer())).toEqual(CLIP);
    const part = await fetch(at, { headers: { range: 'bytes=100-199' } });
    expect(part.status).toBe(206);
    expect(part.headers.get('content-range')).toBe(`bytes 100-199/${CLIP.byteLength}`);
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(CLIP.subarray(100, 200));
    const suffix = await fetch(at, { headers: { range: 'bytes=-16' } });
    expect(suffix.status).toBe(206);
    expect(new Uint8Array(await suffix.arrayBuffer())).toEqual(CLIP.subarray(CLIP.byteLength - 16));
    expect((await fetch(at, { headers: { range: `bytes=${CLIP.byteLength}-` } })).status).toBe(416);
    expect((await fetch(at, { headers: { 'if-none-match': `"${SHA}"` } })).status).toBe(304);
  });
});

const ENGINES = behaviourEngines<[string, BrowserType]>([['chromium', chromium], ['webkit', webkit]]);

describe.each(ENGINES)('in %s', (_name, engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  it('plays the stored video on the published page, from byte ranges, and seeks in it', async () => {
    const page = await browser.newPage();
    const answers: { status: number; range: string | null }[] = [];
    page.on('response', (response) => {
      if (response.url().endsWith(PATH)) answers.push({ status: response.status(), range: response.headers()['content-range'] ?? null });
    });
    await page.goto(`${origin}/`);
    const video = page.locator('video');
    await expect(video.getAttribute('src')).resolves.toBe(PATH);
    await page.waitForFunction(() => (document.querySelector('video') as HTMLVideoElement).readyState >= 2, null, { timeout: 15_000 });
    const played = await page.evaluate(async () => {
      const v = document.querySelector('video') as HTMLVideoElement;
      await v.play();
      await new Promise((done) => setTimeout(done, 700));
      const playing = v.currentTime;
      v.pause();
      await new Promise<void>((done) => {
        v.addEventListener('seeked', () => done(), { once: true });
        v.currentTime = 1.5;
      });
      return { duration: v.duration, playing, seeked: v.currentTime, error: v.error?.code ?? null };
    });
    expect(played.error).toBeNull();
    expect(played.duration).toBeGreaterThan(1.9);
    expect(played.duration).toBeLessThan(2.1);
    expect(played.playing).toBeGreaterThan(0.2);
    expect(played.seeked).toBeCloseTo(1.5, 1);
    // Chromium asks for byte ranges and must get them. WebKit on Linux loads media through GStreamer, which took this
    // small clip whole (seen 2026-12-03); Safari's own range requests (it plays nothing without them) are answered
    // as the raw HTTP test above checks. Status 0 is what WebKit reports for a request it ended itself.
    if (_name === 'chromium') expect(answers.some((a) => a.status === 206 && a.range?.startsWith('bytes '))).toBe(true);
    expect(answers.some((a) => a.status === 200 || a.status === 206)).toBe(true);
    expect(answers.every((a) => a.status === 0 || a.status === 200 || a.status === 206 || a.status === 304)).toBe(true);
    await page.close();
  });
});
