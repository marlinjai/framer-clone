'use client';

// src/app/projects/[projectId]/preview/PreviewMount.tsx
//
// The client island that mounts the preview for a server-loaded project (MT-11).
// It mirrors MT-10's EditorMount, but renders the PreviewShell instead of the
// editor: it hydrates the loaded snapshot into the shared MST store (the SAME
// ingest path EditorApp uses for the editor route) and selects the project's
// home page, so PreviewShell — which reads `editorUI.currentProject` /
// `currentPage` — previews THIS project rather than the seeded in-memory one.
//
// PreviewShell is loaded with `ssr:false` so MST + the browser-only renderer
// never reach the SSR pass; the server page stays a pure server component that
// only resolves the session + serializes the snapshot.

import dynamic from 'next/dynamic';
import React from 'react';
import { useStore } from '@/hooks/useStore';
import type { ProjectSnapshotOut } from '@/models/ProjectModel';
import { openProject } from '@/stores/openProject';
import { CustomCodeSurfaceContext } from '@/lib/renderer/customCode/customCodeSurfaceContext';
import { STANDALONE_CUSTOM_CODE_SURFACE } from '@/components/CustomCodeSurface';
import { SiteFilesContext } from '@/lib/renderer/siteFiles/siteFileElement';

const PreviewShell = dynamic(
  () => import('@/components/preview/PreviewShell'),
  { ssr: false },
);

export default function PreviewMount({
  projectSnapshot,
  projectVersion,
  pageId = null,
}: {
  projectSnapshot: ProjectSnapshotOut;
  /** The site version read with the snapshot (the version lock). */
  projectVersion: number;
  /** `?page=<pageId>` from the address: the page to show. */
  pageId?: string | null;
}) {
  const rootStore = useStore();
  const opened = React.useRef<{ missingPageId?: string } | null>(null);

  if (!opened.current) {
    // The server-loaded project, unless this browser already holds it (came
    // from the editor): then its working copy, unsaved work included, is what
    // gets previewed. The page from `?page=`, else home. See openProject.
    const { missingPageId } = openProject(rootStore, projectSnapshot, pageId, projectVersion);
    opened.current = { missingPageId };
  }

  // The standalone preview: a custom code block shows its box and fallback here (and,
  // from slice C3, its frame), never the editor's tile (src/lib/renderer/customCode).
  return (
    <CustomCodeSurfaceContext.Provider value={STANDALONE_CUSTOM_CODE_SURFACE}>
      {/* A video stored with the site plays from the editor's copy here (src/lib/renderer/siteFiles). */}
      <SiteFilesContext.Provider value={projectSnapshot.id}>
        <PreviewShell missingPageId={opened.current.missingPageId} />
      </SiteFilesContext.Provider>
    </CustomCodeSurfaceContext.Provider>
  );
}
