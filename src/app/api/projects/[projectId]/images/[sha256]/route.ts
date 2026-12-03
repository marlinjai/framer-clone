// src/app/api/projects/[projectId]/images/[sha256]/route.ts
//
// GET /api/projects/<projectId>/images/<sha256>  -> the image bytes
//
// An uploaded file of the project's site, for the editor: the previews in Site
// settings and Page settings, and a video on the canvas and in the preview, which
// asks for byte ranges (answered with 206, src/server/sites/siteFileResponse.ts). Visitors read the same bytes on the site's own
// hosts (src/app/site-images/[file]/route.ts). Guarded like every per-project
// editor route (src/server/domains/guard.ts) with `viewSite`; an unknown,
// malformed or another site's hash answers 404 `image_not_found`, never
// revealing whether it exists elsewhere. The bytes behind a hash never change
// and an image is deleted only once nothing names it, so the browser keeps
// them privately for a year and the hash is the ETag.
//
// DELETE /api/projects/<projectId>/images/<sha256>  (editSite) -> 204
// Deletes an uploaded image nothing names any more: not the settings, not a
// page, not a published version kept for rollback (src/server/sites/
// siteImages.ts, deleteSiteImage). Errors: 404 image_not_found, 409
// image_in_use (the message says where to remove it first), 409 image_busy (a
// save or publish ran at the same moment; try again). Writes one audit line
// (user, image hash, site). Nothing caches these responses in front of the
// app, so a deleted image stays only in browsers that already loaded it.

import { jsonError } from '@/lib/api/respond';
import { withAuthAvailability } from '@/lib/authBrainAvailability';
import { authorizeDomainProject } from '@/server/domains/guard';
import {
  SiteImageError,
  deleteSiteImage,
  matchesEtag,
  readSiteImageType,
  siteImageHeaders,
} from '@/server/sites/siteImages';
import { siteFileResponse } from '@/server/sites/siteFileResponse';
import { readSiteFileForServing } from '@/server/sites/siteFileCache';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

type Ctx = { params: Promise<{ projectId: string; sha256: string }> };

function notFound(): Response {
  return jsonError('image_not_found', 'This image does not exist on this site.', 404);
}

async function handleGET(req: Request, { params }: Ctx): Promise<Response> {
  const { projectId, sha256 } = await params;
  const auth = await authorizeDomainProject(req, projectId, 'viewSite');
  if (!auth.ok) return auth.response;

  if (matchesEtag(req.headers.get('if-none-match'), sha256)) {
    // Checked against the site first, so a 304 never confirms another site's image.
    const type = await readSiteImageType(auth.project.id, sha256);
    if (!type) return notFound();
    return new Response(null, { status: 304, headers: siteImageHeaders(sha256, type, 'private') });
  }
  // A video from the process's kept copy after the first read (src/server/sites/siteFileCache.ts).
  const image = await readSiteFileForServing(auth.project.id, sha256);
  if (!image) return notFound();
  return siteFileResponse(req, image.bytes, siteImageHeaders(sha256, image.contentType, 'private'));
}

async function handleDELETE(req: Request, { params }: Ctx): Promise<Response> {
  const { projectId, sha256 } = await params;
  const auth = await authorizeDomainProject(req, projectId, 'editSite');
  if (!auth.ok) return auth.response;
  try {
    await deleteSiteImage(auth.project.id, sha256);
  } catch (err) {
    if (err instanceof SiteImageError) return jsonError(err.code, err.message, err.status);
    console.error(`[site-images] site ${auth.project.id}: delete failed`, err);
    return jsonError('image_delete_failed', 'The image could not be deleted. Nothing changed; try again in a moment.', 500);
  }
  // The audit line: who deleted which image of which site (no content, no name).
  console.info(`[site-images] audit: user ${auth.userId} deleted ${sha256} from site ${auth.project.id}`);
  return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
}

export const GET = withAuthAvailability(handleGET);
export const DELETE = withAuthAvailability(handleDELETE);
