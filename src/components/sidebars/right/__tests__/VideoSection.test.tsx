import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useStore } from '@/hooks/useStore';
import { getComponentCategory, SECTION_MAP } from '../sectionConfig';
import { ownedProps } from '../ownedKeys';
import { VideoSection } from '../sections/VideoSection';
import { MAX_SITE_VIDEO_BYTES } from '@/lib/site/siteImages';

const VIDEO = `/site-images/${'a'.repeat(64)}.mp4`;
const POSTER = `/site-images/${'b'.repeat(64)}.webp`;
let projects = 0;

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** A project of its own with one video element from the Components panel on its page. */
function setup({ demo = false } = {}) {
  // Not a hook: the editor's one store, which the section reads too.
  // eslint-disable-next-line react-hooks/rules-of-hooks
  const store = useStore();
  const title = `Video panel ${++projects}`;
  store.projectStore.createProject(title);
  const project = store.projectStore.findProjectByTitle(title)!;
  const page = project.findPageBySlug('')!;
  store.editorUI.consumeDemo();
  store.editorUI.setCurrentProject(project);
  store.editorUI.setCurrentPage(page);
  if (demo) store.editorUI.markUnsavedDemo(project.id);
  const video = page.insertRegistryComponent('video', { kind: 'appTree' })!;
  return { store, project, video };
}

const props = (node: { props: unknown }) => node.props as Record<string, unknown>;
const pick = (label: string, file: File) => fireEvent.change(screen.getByLabelText(label), { target: { files: [file] } });
const mp4File = (bytes = 10) => new File([new Uint8Array(bytes)], 'film.mp4', { type: 'video/mp4' });

describe('the Video section', () => {
  it('is the first section of a video element, and owns its playing props', () => {
    const { video } = setup();
    expect(video.type).toBe('video');
    expect(getComponentCategory(video)).toBe('video');
    expect(SECTION_MAP.video[0]).toBe('video');
    for (const key of ['autoPlay', 'controls', 'loop', 'aria-label']) expect(ownedProps('video').has(key)).toBe(true);
    // What has no control of its own here stays in the Custom section: a typed address, muted, inline.
    for (const key of ['src', 'poster', 'muted', 'playsInline']) expect(ownedProps('video').has(key)).toBe(false);
    // From the Components panel: controls on, so a visitor can always play and stop it.
    expect(props(video)).toMatchObject({ controls: true, playsInline: true, preload: 'metadata' });
  });

  it('uploads the video to the site, stores its site path and shows what the server warns about', async () => {
    const { video, project } = setup();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ path: VIDEO, warnings: ['Export it with "fast start".'] }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<VideoSection component={video} />);
    pick('Upload a video file', mp4File());
    await waitFor(() => expect(props(video).src).toBe(VIDEO));
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(`/api/projects/${project.id}/images?kind=video`);
    expect(init.method).toBe('POST');
    expect(screen.getByText('Export it with "fast start".')).toBeTruthy();
    // Its preview is the editor's own copy of the file.
    expect(document.querySelector('video')?.getAttribute('src')).toBe(`/api/projects/${project.id}/images/${'a'.repeat(64)}`);
    fireEvent.click(screen.getAllByRole('button', { name: 'Remove' })[0]);
    expect(props(video).src).toBeUndefined();
  });

  it('uploads the still as a poster', async () => {
    const { video, project } = setup();
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ path: POSTER }), { status: 201 }));
    vi.stubGlobal('fetch', fetchMock);
    render(<VideoSection component={video} />);
    pick('Upload a still for the video', new File([new Uint8Array(4)], 'still.webp', { type: 'image/webp' }));
    await waitFor(() => expect(props(video).poster).toBe(POSTER));
    expect((fetchMock.mock.calls[0] as unknown as [string])[0]).toBe(`/api/projects/${project.id}/images?kind=poster`);
  });

  it('refuses a file over the limit and the demo without sending anything, saying what to do', () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { video } = setup();
    render(<VideoSection component={video} />);
    pick('Upload a video file', mp4File(MAX_SITE_VIDEO_BYTES + 1));
    expect(screen.getByRole('alert').textContent).toContain('a video can be at most 4.0 MB');
    cleanup();
    const demo = setup({ demo: true });
    render(<VideoSection component={demo.video} />);
    pick('Upload a video file', mp4File());
    expect(screen.getByRole('alert').textContent).toContain('Keep as project');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('says why an upload failed and keeps the video as it was', async () => {
    const { video } = setup();
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ error: { code: 'unsupported_image_type', message: 'A video must be an MP4 file.' } }), { status: 415 })));
    render(<VideoSection component={video} />);
    pick('Upload a video file', mp4File());
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('A video must be an MP4 file.'));
    expect(props(video).src).toBeUndefined();
  });

  it('plays by itself only muted, inline and with controls, and switches back off', () => {
    const { video } = setup();
    video.setProps({ controls: undefined });
    render(<VideoSection component={video} />);
    fireEvent.click(screen.getByRole('switch', { name: 'Play by itself, without sound' }));
    expect(props(video)).toMatchObject({ autoPlay: true, muted: true, playsInline: true, controls: true });
    // While it plays by itself, the controls cannot be turned off.
    const controls = screen.getByRole('switch', { name: 'Show the play and pause controls' });
    expect(controls.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(controls);
    expect(props(video).controls).toBe(true);
    fireEvent.click(screen.getByRole('switch', { name: 'Play by itself, without sound' }));
    expect(props(video).autoPlay).toBeUndefined();
    expect(props(video).controls).toBe(true);
    fireEvent.click(controls);
    expect(props(video).controls).toBeUndefined();
  });

  it('flags a video that plays by itself without controls, and lets them be turned on', () => {
    const { video } = setup();
    // As the page generator or an agent may write it.
    video.setProps({ autoPlay: true, muted: true, controls: undefined });
    render(<VideoSection component={video} />);
    const controls = screen.getByRole('switch', { name: 'Show the play and pause controls' });
    expect(controls.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('alert').textContent).toContain('cannot stop it');
    fireEvent.click(controls);
    expect(props(video).controls).toBe(true);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it("sets the name a screen reader announces, and removes it when emptied", () => {
    const { video } = setup();
    render(<VideoSection component={video} />);
    const name = screen.getByLabelText("The video's name for screen readers");
    fireEvent.change(name, { target: { value: 'Watch the build' } });
    expect(props(video)['aria-label']).toBe('Watch the build');
    fireEvent.change(name, { target: { value: '  ' } });
    expect(props(video)['aria-label']).toBeUndefined();
  });
});
