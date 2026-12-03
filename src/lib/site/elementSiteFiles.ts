// src/lib/site/elementSiteFiles.ts
//
// The stored files a page's elements name directly (plan docs/plans/2026-12-03-site-video-files.md):
// the `src` and `poster` of an element, a video and its still above all. PURE. A save checks each
// against what the site stores, as it does a sharing image or a scene's picture
// (src/server/sites/repository.ts, namedImagesOf), so a page never goes live naming a file the
// site does not have; deleting a file is refused while anything names it, by a text search of the
// whole site (src/server/sites/siteImages.ts, referencedHashes), which covers these too.

import { parseSiteFilePath } from './siteImages';

/** The props whose value may be the path of a stored file. */
const FILE_PROPS = ['src', 'poster'] as const;

/** Every stored file's path an element of `document` names in its `src` or `poster` (any depth, nodes or arrays). */
export function elementSiteFilePaths(document: unknown): string[] {
  const found = new Set<string>();
  const seen = new Set<object>();
  const stack: unknown[] = [document];
  while (stack.length > 0) {
    const value = stack.pop();
    if (!value || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    if (Array.isArray(value)) {
      for (const item of value) stack.push(item);
      continue;
    }
    const record = value as Record<string, unknown>;
    const props = record.props;
    if (typeof record.type === 'string' && props && typeof props === 'object' && !Array.isArray(props)) {
      for (const key of FILE_PROPS) {
        const path = (props as Record<string, unknown>)[key];
        if (typeof path === 'string' && parseSiteFilePath(path)) found.add(path);
      }
    }
    for (const child of Object.values(record)) stack.push(child);
  }
  return [...found];
}
