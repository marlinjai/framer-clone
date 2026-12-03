/* eslint-disable @typescript-eslint/no-explicit-any */
// A video stored with its site on every surface (plan docs/plans/2026-12-03-site-video-files.md): the
// canvas and the preview run on the editor's host, which does not serve `/site-images/...`, so they
// load the editor's copy; a published or preview-host page keeps the stored path, which its host serves.
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render } from '@testing-library/react';
import PageModel from '@/models/PageModel';
import HeadlessPageRenderer from '../HeadlessPageRenderer';
import { renderComponentNode } from '@/lib/renderer/server/renderComponentNode';
import { SiteFilesContext, namesSiteFile, withEditorFileAddresses } from '../siteFiles/siteFileElement';

const SHA = 'd'.repeat(64);
const VIDEO = `/site-images/${SHA}.mp4`;
const POSTER = `/site-images/${'e'.repeat(64)}.webp`;
const EDITOR_VIDEO = `/api/projects/site-1/images/${SHA}`;
const EDITOR_POSTER = `/api/projects/site-1/images/${'e'.repeat(64)}`;

function makePage(video: Record<string, unknown>) {
  return PageModel.create({
    id: 'page-video',
    slug: 'video',
    metadata: { title: 'Video', description: '', keywords: [], ogTitle: '', ogDescription: '', ogImage: '', canonicalUrl: '' },
    appComponentTree: {
      id: 'root',
      type: 'div',
      componentType: 'host',
      canvasNodeType: 'component',
      props: {},
      children: [
        { id: 'film', type: 'video', componentType: 'host', props: video, children: [] },
        { id: 'still', type: 'img', componentType: 'host', props: { src: 'https://images.unsplash.com/a.jpg', alt: '' } },
      ],
    },
    canvasNodes: {
      'viewport-desktop': {
        id: 'viewport-desktop', type: 'div', componentType: 'host', canvasNodeType: 'viewport', label: 'Desktop',
        breakpointId: 'bp-desktop', breakpointMinWidth: 1280, viewportWidth: 1280, viewportHeight: 800, canvasX: 0, canvasY: 0, props: {},
      },
    },
  } as any);
}

afterEach(cleanup);

describe('a stored video on the editor surfaces', () => {
  it("plays the editor's copy of the file and its still in the preview", () => {
    const page = makePage({ src: VIDEO, poster: POSTER, controls: true, 'aria-label': 'Watch the build' });
    const { container } = render(
      <SiteFilesContext.Provider value="site-1">
        <HeadlessPageRenderer page={page} breakpointId="bp-desktop" />
      </SiteFilesContext.Provider>,
    );
    const video = container.querySelector('video')!;
    expect(video.getAttribute('src')).toBe(EDITOR_VIDEO);
    expect(video.getAttribute('poster')).toBe(EDITOR_POSTER);
    expect(video.getAttribute('aria-label')).toBe('Watch the build');
    expect(video.hasAttribute('controls')).toBe(true);
    expect(video.getAttribute('data-inner-component-id')).toBe('film');
    // Nothing else changes: an address that is no stored file stays as it is.
    expect(container.querySelector('img')!.getAttribute('src')).toBe('https://images.unsplash.com/a.jpg');
    // The node keeps the stored path: what is saved does not change.
    expect((page.appComponentTree.children[0].props as any).src).toBe(VIDEO);
  });

  it('leaves the path alone where no project is open (the browser-only demo stores no files)', () => {
    const page = makePage({ src: VIDEO });
    const { container } = render(<HeadlessPageRenderer page={page} breakpointId="bp-desktop" />);
    expect(container.querySelector('video')!.getAttribute('src')).toBe(VIDEO);
  });

  it('maps only src and poster, and only stored files', () => {
    expect(namesSiteFile({ src: 'https://x.test/v.mp4' })).toBe(false);
    expect(namesSiteFile({ poster: POSTER })).toBe(true);
    expect(withEditorFileAddresses({ src: VIDEO, title: VIDEO, poster: 'https://x.test/p.jpg' }, 'site-1')).toEqual({
      src: EDITOR_VIDEO,
      title: VIDEO,
      poster: 'https://x.test/p.jpg',
    });
  });
});

describe('a stored video on a published page', () => {
  it('keeps the stored path, which the site host serves', () => {
    const html = renderToStaticMarkup(
      renderComponentNode({ id: 'film', type: 'video', props: { src: VIDEO, poster: POSTER, controls: true }, children: [] } as never) as never,
    );
    expect(html).toContain(`src="${VIDEO}"`);
    expect(html).toContain(`poster="${POSTER}"`);
  });
});
