'use client';

// src/lib/renderer/siteFiles/siteFileElement.tsx
//
// An element that names a stored file of its site in `src` or `poster` (a video and its still,
// plan docs/plans/2026-12-03-site-video-files.md), as the editor's surfaces draw it. The stored
// path, `/site-images/<sha256>.<ext>`, is served on the site's own hosts only; the canvas and the
// preview run on the editor's host, which answers that path with 404, so here each such address
// becomes the editor's own copy of the file (behind sign-in, src/app/api/projects/[projectId]/
// images/[sha256]). Published and preview-host pages never come through here: their renderer
// (src/lib/renderer/server) writes the stored path, which their host serves. The node keeps the
// stored path, so this changes nothing that is saved.
//
// Kept apart from createComponentElement.tsx so the context lives in a client module.

import React from 'react';
import { editorSiteFileUrl, parseSiteFilePath } from '@/lib/site/siteImages';

/** The project whose files the editor's surfaces show, or null (the browser-only demo, which stores none). */
export const SiteFilesContext = React.createContext<string | null>(null);

const FILE_PROPS = ['src', 'poster'] as const;

/** True when the element names a stored file of its site in `src` or `poster`. */
export function namesSiteFile(props: Record<string, unknown>): boolean {
  return FILE_PROPS.some((key) => typeof props[key] === 'string' && parseSiteFilePath(props[key] as string) !== null);
}

/** `props` with each stored file's path as the editor's address of that file; unchanged without a project. */
export function withEditorFileAddresses(props: Record<string, unknown>, projectId: string | null): Record<string, unknown> {
  if (!projectId) return props;
  const next = { ...props };
  for (const key of FILE_PROPS) {
    const value = props[key];
    const address = typeof value === 'string' ? editorSiteFileUrl(projectId, value) : null;
    if (address) next[key] = address;
  }
  return next;
}

/** The element as createComponentElement would emit it, with the editor's addresses of its files. */
export function SiteFileElement({
  tag,
  domProps,
  isVoid,
  children,
}: {
  tag: string;
  domProps: Record<string, unknown>;
  isVoid: boolean;
  children?: React.ReactNode;
}): React.ReactElement {
  const projectId = React.useContext(SiteFilesContext);
  const props = withEditorFileAddresses(domProps, projectId);
  if (isVoid) {
    const { children: _ignored, ...rest } = props;
    void _ignored;
    return React.createElement(tag, rest);
  }
  return React.createElement(tag, props, children);
}
