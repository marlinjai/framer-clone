import 'server-only';

// src/server/sites/siteFileCache.ts
//
// The bytes of a stored site video, kept in this process between requests (plan
// docs/plans/2026-12-03-site-video-files.md). A video element asks for many small byte ranges, and each would
// otherwise read the whole file (up to 4 MB) from the database: a visitor's playback, or anyone sending one-byte
// ranges in a loop, would turn tiny requests into full reads. The bytes behind a hash never change, so a kept copy
// is never stale; whether the file still exists is asked of the database on every request (its type only, a few
// bytes), so a deleted video stops being served at once. Pictures are read as before: they are not asked for in
// ranges. Bounded: at most 32 MB in all, the least recently used goes first. Process memory: production runs one
// container. Kept on globalThis so a development hot reload does not split it.

import { readSiteImage, readSiteImageType } from './siteImages';
import type { SiteImageContentType } from '@/lib/site/siteImages';

export const SITE_FILE_CACHE_BYTES = 32 * 1024 * 1024;

interface Readers {
  readType: typeof readSiteImageType;
  readFile: typeof readSiteImage;
}

interface CacheState {
  bodies: Map<string, Uint8Array>;
  size: number;
}

const KEY = Symbol.for('lumitra.siteFileCache');

function state(): CacheState {
  const g = globalThis as unknown as Record<symbol, CacheState | undefined>;
  return (g[KEY] ??= { bodies: new Map(), size: 0 });
}

function remember(key: string, bytes: Uint8Array, limit: number): void {
  const s = state();
  if (bytes.byteLength > limit || s.bodies.has(key)) return;
  s.bodies.set(key, bytes);
  s.size += bytes.byteLength;
  for (const [oldest, kept] of s.bodies) {
    if (s.size <= limit) break;
    s.bodies.delete(oldest);
    s.size -= kept.byteLength;
  }
}

/**
 * One stored file of the site with its bytes, or null (unknown, deleted, or another site's hash): a video from the
 * kept copy once it has been read, after the database confirms it is still stored.
 */
export async function readSiteFileForServing(
  siteId: string,
  sha256: string,
  readers: Readers = { readType: readSiteImageType, readFile: readSiteImage },
  limit = SITE_FILE_CACHE_BYTES,
): Promise<{ contentType: SiteImageContentType; bytes: Uint8Array } | null> {
  const key = `${siteId}:${sha256}`;
  const s = state();
  const kept = s.bodies.get(key);
  if (kept) {
    const type = await readers.readType(siteId, sha256);
    // Another request may have evicted or replaced the entry while this one waited: touch the map (and its count)
    // only when it still holds this copy, so the count never drifts from what the map holds.
    const stillKept = s.bodies.get(key) === kept;
    if (type !== 'video/mp4') {
      if (stillKept && s.bodies.delete(key)) s.size -= kept.byteLength;
      return type ? readers.readFile(siteId, sha256) : null;
    }
    if (stillKept) {
      // Most recently used: last in the map's order.
      s.bodies.delete(key);
      s.bodies.set(key, kept);
    }
    return { contentType: type, bytes: kept };
  }
  const file = await readers.readFile(siteId, sha256);
  if (file?.contentType === 'video/mp4') remember(key, file.bytes, limit);
  return file;
}

/** What is kept now (tests). */
export function __siteFileCacheSizeForTests(): { entries: number; bytes: number; counted: number } {
  const s = state();
  return { entries: s.bodies.size, bytes: [...s.bodies.values()].reduce((sum, b) => sum + b.byteLength, 0), counted: s.size };
}

/** Forget every kept copy (tests). */
export function __clearSiteFileCacheForTests(): void {
  const s = state();
  s.bodies.clear();
  s.size = 0;
}
