'use client';
// src/components/sidebars/right/sections/VideoSection.tsx
//
// The properties panel's section for a video element (plan docs/plans/2026-12-03-site-video-files.md):
// the video file and the still shown before it plays, both uploaded and stored with the site
// (`/site-images/<sha256>.mp4` and a picture, src/lib/site/siteImages.ts), how it plays (controls,
// loop, playing by itself muted) and the name a screen reader announces. An address typed by hand
// stays possible in the Custom section.
//
// Playing by itself sets `autoPlay`, `muted` and `playsInline` together: browsers start a video on
// their own only when it is muted, and a phone only inline. Its controls cannot be turned off while it does
// (one that came without them, from the page generator or an agent, is flagged), and turning it off leaves them on.

import React, { useRef, useState } from 'react';
import { observer } from 'mobx-react-lite';
import { Film } from 'lucide-react';
import type { ComponentInstance } from '@/models/ComponentModel';
import { useStore } from '@/hooks/useStore';
import { CollapsibleSection, PropertyRow, PropertySwitch, TextInput } from '../primitives';
import { FIELD_LABEL } from '../primitives/field';
import { uploadFailureMessage } from '@/components/site/SiteImageField';
import {
  MAX_SITE_IMAGE_BYTES,
  MAX_SITE_VIDEO_BYTES,
  editorSiteFileUrl,
  formatBytes,
  isSiteImagePath,
  isSiteVideoPath,
} from '@/lib/site/siteImages';

const HINT = 'text-[11px] leading-snug text-muted-foreground';
const ERROR = 'text-[11px] leading-snug text-destructive';
const TEXT_BUTTON =
  'h-7 flex-none rounded-[6px] border border-border px-2.5 text-[11px] text-foreground transition-colors ' +
  'hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand disabled:opacity-50';

interface VideoSectionProps {
  component: ComponentInstance;
  breakpointId?: string;
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

type FileKind = 'video' | 'poster';

const FILE_TEXT: Record<FileKind, { label: string; noun: string; accept: string; max: number; hint: string }> = {
  video: {
    label: 'Video file',
    noun: 'video',
    accept: 'video/mp4',
    max: MAX_SITE_VIDEO_BYTES,
    hint: `MP4 (H.264, exported with fast start), up to ${formatBytes(MAX_SITE_VIDEO_BYTES)}. It is stored with this site and listed under Uploaded images in Site settings.`,
  },
  poster: {
    label: 'Still before it plays',
    noun: 'still',
    accept: 'image/png,image/jpeg,image/webp',
    max: MAX_SITE_IMAGE_BYTES,
    hint: `PNG, JPEG or WebP, up to ${formatBytes(MAX_SITE_IMAGE_BYTES)}. Shown until the video plays, and in its place where it cannot play.`,
  },
};

/** One stored file of the element: upload, replace or remove it. */
function StoredFileSetting({
  kind,
  projectId,
  demo,
  value,
  onChange,
}: {
  kind: FileKind;
  projectId: string | undefined;
  demo: boolean;
  value: string;
  onChange: (value: string | undefined) => void;
}) {
  const text = FILE_TEXT[kind];
  const fileRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState('');
  const [notes, setNotes] = useState<string[]>([]);
  const [progress, setProgress] = useState('');
  const stored = kind === 'video' ? isSiteVideoPath(value) : isSiteImagePath(value);
  const preview = projectId && stored ? editorSiteFileUrl(projectId, value) : null;

  const upload = async (file: File) => {
    setProblem('');
    setNotes([]);
    setProgress('');
    if (!projectId || demo) {
      // The demo lives in this browser tab only: no server holds it, so there is nowhere to store a file.
      setProblem(`The demo is not stored anywhere yet, so it cannot hold a ${text.noun}. Choose Keep as project in the editor, then upload the ${text.noun}.`);
      return;
    }
    if (file.size > text.max) {
      setProblem(`This file is ${formatBytes(file.size)}; a ${text.noun} can be at most ${formatBytes(text.max)}. Export it smaller and try again.`);
      return;
    }
    setBusy(true);
    setProgress(`Uploading the ${text.noun}.`);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/images?kind=${kind}`, {
        method: 'POST',
        headers: { 'content-type': file.type || 'application/octet-stream' },
        body: file,
      });
      const body = (await res.json().catch(() => null)) as { path?: string; warnings?: string[]; error?: { message?: string } } | null;
      if (!res.ok || !body?.path) {
        setProgress('');
        setProblem(uploadFailureMessage(res.status, body?.error?.message, `upload the ${text.noun}`));
        return;
      }
      onChange(body.path);
      setNotes(Array.isArray(body.warnings) ? body.warnings : []);
      setProgress(`The ${text.noun} is uploaded.`);
    } catch {
      setProgress('');
      setProblem(`The ${text.noun} could not be sent (no connection to the server). Check the connection and upload it again.`);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className={FIELD_LABEL}>{text.label}</span>
      <div className="flex min-w-0 items-center gap-2">
        {preview && kind === 'poster' ? (
          // The editor's own address of the stored still (behind sign-in); the element stores its site path.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={preview} alt="" className="h-9 w-14 flex-none rounded-[5px] border border-border object-cover" />
        ) : preview ? (
          <video src={preview} muted preload="metadata" aria-hidden="true" className="h-9 w-14 flex-none rounded-[5px] border border-border object-cover" />
        ) : (
          <span className="flex h-9 w-14 flex-none items-center justify-center rounded-[5px] border border-dashed border-border text-[10px] text-muted-foreground">
            {value ? 'Address' : 'None'}
          </span>
        )}
        <button type="button" className={TEXT_BUTTON} disabled={busy} onClick={() => fileRef.current?.click()}>
          {busy ? 'Uploading...' : value ? 'Replace' : 'Upload'}
        </button>
        {value ? (
          <button type="button" className={TEXT_BUTTON} disabled={busy} onClick={() => onChange(undefined)}>
            Remove
          </button>
        ) : null}
        <input
          ref={fileRef}
          type="file"
          accept={text.accept}
          className="sr-only"
          aria-label={kind === 'video' ? 'Upload a video file' : 'Upload a still for the video'}
          onChange={(e) => {
            const file = e.target.files?.[0];
            e.target.value = '';
            if (file) void upload(file);
          }}
        />
      </div>
      <p role="status" aria-live="polite" className="sr-only">
        {progress}
      </p>
      {problem ? (
        <p role="alert" className={ERROR}>
          {problem}
        </p>
      ) : (
        <p className={HINT}>{text.hint}</p>
      )}
      {notes.map((note) => (
        <p key={note} className={HINT}>
          {note}
        </p>
      ))}
    </div>
  );
}

export const VideoSection = observer(({ component }: VideoSectionProps) => {
  const { editorUI } = useStore();
  const projectId = editorUI.currentProject?.id;
  const demo = editorUI.isUnsavedDemo;
  const props = component.props as Record<string, unknown>;
  const autoPlays = props.autoPlay === true;
  const set = (patch: Record<string, unknown>) => component.setProps(patch);

  return (
    <CollapsibleSection title="Video" icon={<Film size={14} />} normalOnly>
      <StoredFileSetting kind="video" projectId={projectId} demo={demo} value={str(props.src)} onChange={(src) => set({ src })} />
      <StoredFileSetting kind="poster" projectId={projectId} demo={demo} value={str(props.poster)} onChange={(poster) => set({ poster })} />
      <PropertyRow label="Controls">
        <PropertySwitch
          checked={props.controls === true}
          aria-label="Show the play and pause controls"
          // A video that plays by itself keeps its controls, so a visitor can always stop it (WCAG 2.2.2): they can be
          // turned on, never off, while it does.
          aria-disabled={autoPlays && props.controls === true}
          onCheckedChange={(on) => {
            if (autoPlays && !on) return;
            set({ controls: on ? true : undefined });
          }}
        />
      </PropertyRow>
      {autoPlays && props.controls !== true ? (
        <p role="alert" className={ERROR}>
          This video plays by itself but has no controls, so a visitor cannot stop it. Turn Controls on.
        </p>
      ) : null}
      <PropertyRow label="Loop">
        <PropertySwitch checked={props.loop === true} aria-label="Start again at the end" onCheckedChange={(on) => set({ loop: on ? true : undefined })} />
      </PropertyRow>
      <PropertyRow label="Plays by itself">
        <PropertySwitch
          checked={autoPlays}
          aria-label="Play by itself, without sound"
          onCheckedChange={(on) =>
            // Browsers start a video on their own only when it is muted, a phone only inline; the controls stay
            // so a visitor can stop it (WCAG 2.2.2, pause, stop, hide).
            set(on ? { autoPlay: true, muted: true, playsInline: true, controls: true } : { autoPlay: undefined })
          }
        />
      </PropertyRow>
      {autoPlays ? (
        <p className={HINT}>
          It plays without sound as soon as the page shows it, for every visitor, including those who asked their device
          for less motion, so keep it short and calm. Its controls stay on while it plays by itself.
        </p>
      ) : null}
      <PropertyRow label="Name">
        <TextInput
          value={str(props['aria-label'])}
          maxLength={200}
          placeholder="What the video shows"
          aria-label="The video's name for screen readers"
          onChange={(e) => {
            const next = e.target.value;
            set({ 'aria-label': next.trim() === '' ? undefined : next.slice(0, 200) });
          }}
        />
      </PropertyRow>
      <p className={HINT}>The name a screen reader announces. Describe what happens in it in text on the page too: a video has no words a screen reader can read.</p>
    </CollapsibleSection>
  );
});

VideoSection.displayName = 'VideoSection';
