---
type: plan
status: in-progress
date: 2026-12-03
title: "Sites stores a page's video"
summary: "A site stores an MP4 video (and the still shown before it plays) like its uploaded pictures, in the existing site_images table, served at /site-images/<sha256>.mp4 on the site's own hosts with byte ranges, so Safari plays it. Uploaded from the properties panel's new Video section; a Video entry in the Components panel. Asked for by Marlin on 2026-12-03 for the public Sites product page, whose demo video until now could only sit inline in the page."
tags: [framer-clone, sites, media, video, uploads]
projects: [framer-clone]
---

# Sites stores a page's video

## Request

Marlin, 2026-12-03, answering the review of the private Sites product page (version 75 of the branch "Test new design"):
"Prepare publishing: a separate branch from main with only the sites page and the six new home elements, a hosted video
file and the demo title fix." Sites stored only pictures (PNG, JPEG, WebP, ICO up to 2 MB), so the page carried its
13.5 second demo as a `data:` address inside the page document, about 1.2 MB in every save and every published copy.

## Decisions (decided by the building session, say so if you disagree)

1. **The site's own file store, not another host.** A video is a row in `site_images` like a picture (one widening
   migration, `20261203120000_site_videos`, lets its two checks take `video/mp4` up to 4 MB; no rollback is needed),
   named by its hash, served at `/site-images/<sha256>.mp4` on every host of the site, kept while anything names it
   (the existing text search over settings, pages, revisions and branches finds `.mp4` paths too). No third party and
   no second sign-in; a branch uses its main site's files, as for pictures.
2. **MP4 only, at most 4 MB.** The one container every browser plays. The check reads the boxes of the file
   (`src/lib/site/videoHeader.ts`): an MP4 brand, a movie box with a picture track, its size. It warns, never refuses,
   when the movie box comes after the media data (no fast start) or the video is not H.264. 4 MB is above the video
   plan's 3 MB budget for a 13 second loop and keeps a whole-file read per request cheap; the per-site budget (100
   files, 50 MB) is unchanged.
3. **A video is never a picture.** The path a favicon, a sharing image or an FX scene accepts names pictures only
   (`parseSiteImagePath`); a video's path is only taken by an element's `src` (or a poster's path by `poster`).
4. **Byte ranges on both serving routes** (`src/server/sites/siteFileResponse.ts`): 206 for one range, 416 past the
   end, the whole file for several ranges or a stale `If-Range`. Safari plays a video only from a server that does this.
5. **The editor shows its own copy.** The canvas and the preview run on the editor's host, which does not serve
   `/site-images/`; there an element naming a stored file loads `/api/projects/<id>/images/<sha256>` (behind sign-in).
   The node keeps the stored path, and published and preview-host pages write it as stored.
6. **A save is checked like a picture's.** A page or a component naming a stored file the site does not have is
   refused (`site_image_missing`).
7. **The Video section** in the properties panel: the file and its still (upload, replace, remove), controls, loop,
   "Plays by itself" (sets autoplay, muted and inline together, keeps the controls) and the accessible name. A Video
   entry in the Components panel starts with controls on and no file. Like every entry, the page generator knows it.

## Protections and whom each protects against

| Protection | Against |
| --- | --- |
| Type read from the bytes, MP4 brands and a picture track required | A visitor's browser being handed a file that is not the video the owner meant (an HTML or script file renamed `.mp4` served from the site's origin) |
| `nosniff` and `default-src 'none'; sandbox` on every file response (unchanged) | The same: a stored file can never run as a document on the site's origin |
| 4 MB per video, 100 files and 50 MB per site (unchanged) | One company filling the shared database |
| A video path is never accepted as a favicon, sharing image or scene picture | Owners' own mistakes that would break a sharing preview |
| Upload rate limit and the per-project editor guard (unchanged) | Another company's users, and a runaway client |

## Rollout

1. Pull request with the code, the migration and tests; merging deploys nothing (the deploy workflow is manual, and the
   box workflow publishes nothing for a database change).
2. With Marlin's release go: deploy, upload the Sites demo (`kind=video`) and its still (`kind=poster`) to the site
   "Lumitra (new landing page)", switch the video on the branch "Sites product page" from its inline copy to the stored
   path, prove playback in Chromium and WebKit on the branch preview, then the review and publish go.

## Reality

- 2026-12-03: built on `feat/site-video-files`; unit, panel and database-backed tests added.
