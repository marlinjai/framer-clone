import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('../siteImages', () => ({ readSiteImage: vi.fn(), readSiteImageType: vi.fn() }));

import { __clearSiteFileCacheForTests, __siteFileCacheSizeForTests, readSiteFileForServing } from '../siteFileCache';

const video = (n: number) => ({ contentType: 'video/mp4' as const, bytes: new Uint8Array(n).fill(n % 256) });

function readers(files: Record<string, { contentType: 'video/mp4' | 'image/png'; bytes: Uint8Array }>) {
  const readFile = vi.fn(async (_site: string, sha: string) => files[sha] ?? null);
  const readType = vi.fn(async (_site: string, sha: string) => files[sha]?.contentType ?? null);
  return { readFile, readType };
}

beforeEach(() => __clearSiteFileCacheForTests());

describe('readSiteFileForServing', () => {
  it('reads a video whole once, then answers from the kept copy after asking whether it still exists', async () => {
    const r = readers({ a: video(100) });
    expect((await readSiteFileForServing('s1', 'a', r))?.bytes.byteLength).toBe(100);
    for (let i = 0; i < 5; i++) expect((await readSiteFileForServing('s1', 'a', r))?.contentType).toBe('video/mp4');
    expect(r.readFile).toHaveBeenCalledTimes(1);
    expect(r.readType).toHaveBeenCalledTimes(5);
  });

  it('stops serving a deleted video at once', async () => {
    const files: Record<string, ReturnType<typeof video>> = { a: video(10) };
    const r = readers(files);
    await readSiteFileForServing('s1', 'a', r);
    delete files.a;
    expect(await readSiteFileForServing('s1', 'a', r)).toBeNull();
  });

  it('keeps no copy of a picture, nor of another site under the same hash', async () => {
    const r = readers({ p: { contentType: 'image/png', bytes: new Uint8Array(4) } });
    await readSiteFileForServing('s1', 'p', r);
    await readSiteFileForServing('s1', 'p', r);
    expect(r.readFile).toHaveBeenCalledTimes(2);
    const v = readers({ a: video(10) });
    await readSiteFileForServing('s1', 'a', v);
    await readSiteFileForServing('s2', 'a', v);
    expect(v.readFile).toHaveBeenCalledTimes(2);
  });

  it('holds at most its limit, dropping the least recently used first', async () => {
    const r = readers({ a: video(40), b: video(40), c: video(40) });
    await readSiteFileForServing('s', 'a', r, 100);
    await readSiteFileForServing('s', 'b', r, 100);
    await readSiteFileForServing('s', 'a', r, 100); // a is now the most recent
    await readSiteFileForServing('s', 'c', r, 100); // over 100: b goes
    r.readFile.mockClear();
    await readSiteFileForServing('s', 'a', r, 100);
    await readSiteFileForServing('s', 'c', r, 100);
    expect(r.readFile).not.toHaveBeenCalled();
    await readSiteFileForServing('s', 'b', r, 100);
    expect(r.readFile).toHaveBeenCalledTimes(1);
  });

  it('keeps its count true when requests overlap with an eviction or a delete', async () => {
    const files: Record<string, ReturnType<typeof video>> = { a: video(40), b: video(40), c: video(40) };
    const r = readers(files);
    let release: () => void = () => {};
    await readSiteFileForServing('s', 'a', r, 100);
    // a's existence check waits while b and c are read, which evicts a.
    r.readType.mockImplementationOnce(async () => { await new Promise<void>((done) => { release = done; }); return 'video/mp4'; });
    const slow = readSiteFileForServing('s', 'a', r, 100);
    await readSiteFileForServing('s', 'b', r, 100);
    await readSiteFileForServing('s', 'c', r, 100);
    release();
    expect((await slow)?.bytes.byteLength).toBe(40);
    const after = __siteFileCacheSizeForTests();
    expect(after.counted).toBe(after.bytes);
    expect(after.bytes).toBeLessThanOrEqual(100);

    // Two requests for a video deleted meanwhile subtract its size once.
    __clearSiteFileCacheForTests();
    await readSiteFileForServing('s', 'a', r, 100);
    delete files.a;
    await Promise.all([readSiteFileForServing('s', 'a', r, 100), readSiteFileForServing('s', 'a', r, 100)]);
    expect(__siteFileCacheSizeForTests()).toEqual({ entries: 0, bytes: 0, counted: 0 });
  });
});
