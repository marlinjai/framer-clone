'use client';

// src/components/customCode/ProposalReview.tsx
//
// A custom code proposal in the properties panel (plan docs/plans/2026-11-02-sandboxed-custom-code.md, D7 and D120
// to D125): who proposed it, its title, what it may read, change and fire, and the code itself as plain text, never
// run. A person who may write custom code on this site presses Accept: the page is saved first (the server must hold
// the block, D108), the guarded route stores the proposal row's code (never anything sent from here but ids and the
// hash read), and the block then names the stored hash through one model action, one undo step. A proposal that no
// longer exists (pruned, or brought back by a rollback, D124) offers an empty block in its place.
//
// Every refusal is shown with its reason, in an alert region.

import React from 'react';
import { observer } from 'mobx-react-lite';
import { isAlive } from 'mobx-state-tree';
import type { ComponentInstance } from '@/models/ComponentModel';
import { CUSTOM_CODE_PROP, parseCustomCode } from '@/lib/customCode/customCode';
import { describeDeclaration, sizeInWords } from '@/lib/customCode/authoring';
import { CODE_HIDDEN_CHARACTERS_MARKED } from '@/lib/customCode/customCode';
import { utf8ByteLength } from '@/lib/customCode/contract';
import { existingAutosave } from '@/lib/projects/autosave';
import {
  CUSTOM_CODE_SAVE_TIMEOUT_MS,
  acceptCustomCodeProposal,
  fetchCustomCodeProposal,
  withinTime,
  type StoredProposal,
} from '@/components/customCode/customCodeClient';
import { useCustomCodeAuthoring } from '@/components/customCode/CustomCodeAuthoring';
import { HINT, REASON, SMALL_BUTTON } from '@/components/sidebars/right/sections/behaviourShared';

interface ProposalReviewProps {
  component: ComponentInstance;
  projectId: string;
  pageId: string;
  /** The proposal the block names. */
  proposal: string;
  /** Whether this person may accept: custom code switched on, a workspace admin, the main site. */
  mayWrite: boolean;
  /** A state's name by its id, for the sentence about what the code may read and change. */
  nameOf: (id: string) => string;
}

type Read =
  | { phase: 'loading' }
  | { phase: 'ready'; proposal: StoredProposal }
  | { phase: 'gone' }
  | { phase: 'failed'; message: string };

type Outcome = { kind: 'done' | 'refused'; text: string } | null;

/** U+200D as text. */
function codePoint(character: string): string {
  return `U+${character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}`;
}

/**
 * The code as text with every invisible character drawn as a marked `U+XXXX` (security review 1, L1): what the person
 * reads must be what runs, so nothing in it may hide or reorder text.
 */
function visibleCode(document: string): React.ReactNode[] {
  const parts = document.replace(/\r\n/g, '\n').split(new RegExp(`(${CODE_HIDDEN_CHARACTERS_MARKED.source})`, 'gu'));
  return parts.map((part, i) => (i % 2 === 1
    ? <mark key={i} className="rounded-[3px] bg-destructive/20 px-0.5 text-destructive" data-invisible-character="">{codePoint(part)}</mark>
    : part));
}

/** Every way a line ends in JavaScript: a lone carriage return and the two separators end a comment too. */
const LINE_END = /\r\n|\r|\n|\u2028|\u2029/;

/** How many lines the code has and how long its longest is, in one pass (a loop: 256 KB of line ends is fine). */
function lineFacts(document: string): { lines: number; longest: number } {
  const lines = document.split(LINE_END);
  let longest = 0;
  for (const line of lines) if (line.length > longest) longest = line.length;
  return { lines: lines.length, longest };
}

/** How many hidden characters the code holds, a CR LF line end not counted. */
function hiddenCount(document: string): number {
  return (document.replace(/\r\n/g, '\n').match(new RegExp(CODE_HIDDEN_CHARACTERS_MARKED.source, 'gu')) ?? []).length;
}

/** The proposal the block names now, or null. */
function namedProposal(component: ComponentInstance): string | null {
  const parsed = parseCustomCode((component.props as Record<string, unknown>)[CUSTOM_CODE_PROP]);
  return parsed.ok && parsed.value.kind === 'proposal' ? parsed.value.proposal : null;
}

export const ProposalReview = observer(({ component, projectId, pageId, proposal, mayWrite, nameOf }: ProposalReviewProps) => {
  // The provider outlives this view, which closes once the block names the accepted hash: it says the outcome.
  const { announce, reload } = useCustomCodeAuthoring();
  const [read, setRead] = React.useState<Read>({ phase: 'loading' });
  const [generation, setGeneration] = React.useState(0);
  const [running, setRunning] = React.useState(false);
  const [outcome, setOutcome] = React.useState<Outcome>(null);
  const [whole, setWhole] = React.useState(false);
  const document = read.phase === 'ready' ? read.proposal.document : '';
  const facts = React.useMemo(() => lineFacts(document), [document]);
  const hidden = React.useMemo(() => hiddenCount(document), [document]);
  const shown = React.useMemo(() => visibleCode(document), [document]);

  React.useEffect(() => {
    let live = true;
    setRead({ phase: 'loading' });
    void fetchCustomCodeProposal(projectId, proposal).then((result) => {
      if (!live) return;
      if (result.ok) setRead({ phase: 'ready', proposal: result.value });
      else if (result.status === 404 && result.code === 'proposal_not_found') setRead({ phase: 'gone' });
      else setRead({ phase: 'failed', message: result.message });
    });
    return () => {
      live = false;
    };
  }, [projectId, proposal, generation]);

  const accept = async (stored: StoredProposal) => {
    if (running || !stored.sha256) return;
    setRunning(true);
    setOutcome(null);
    const end = (kind: 'done' | 'refused', text: string) => {
      setOutcome({ kind, text });
      setRunning(false);
    };
    try {
      // D108: the server checks the block on the saved page, so the page is saved first.
      const autosave = existingAutosave(projectId);
      if (autosave) {
        const flushed = await withinTime(autosave.flush(), CUSTOM_CODE_SAVE_TIMEOUT_MS);
        if (!flushed) return end('refused', 'The page did not finish saving in time, so nothing was accepted. Once the page shows Saved, accept again.');
        if (autosave.hasUnsavedWork()) return end('refused', 'The page is not saved yet (see the save status at the top), so nothing was accepted. Once the page shows Saved, accept again.');
      }
      const result = await acceptCustomCodeProposal(projectId, { pageId, nodeId: component.id, proposal, sha256: stored.sha256, title: stored.title });
      if (!result.ok) {
        if (result.code === 'proposal_changed') setGeneration((n) => n + 1);
        return end('refused', result.message);
      }
      // Applied only to the block as it was when Accept was pressed (D109).
      if (!isAlive(component) || namedProposal(component) !== proposal) {
        return end('refused', 'The block changed while accepting, so nothing was applied to it. The code is stored; accept again to use it.');
      }
      const write = component.setCustomCode({ sha256: result.value.sha256, title: result.value.title });
      if (!write.ok) return end('refused', write.reason);
      end('done', 'Accepted. Publish the page to put the code live.');
      announce('Proposal accepted. Publish the page to put the code live.');
      reload();
    } catch (error) {
      console.error('[custom code] accept failed', error instanceof Error ? error.name : error);
      end('refused', 'The proposal could not be accepted. Nothing was changed; try again.');
    }
  };

  const startEmpty = () => {
    const write = component.clearCustomCodeProposal();
    if (!write.ok) setOutcome({ kind: 'refused', text: write.reason });
  };

  return (
    <div className="flex flex-col gap-2" data-testid="custom-code-proposal">
      {read.phase === 'loading' && <p className={HINT} role="status">Loading the proposed code…</p>}
      {read.phase === 'failed' && (
        <div className="flex items-start gap-2">
          <p className={REASON} role="alert">{read.message}</p>
          <button type="button" className={SMALL_BUTTON} onClick={() => setGeneration((n) => n + 1)}>Retry</button>
        </div>
      )}
      {read.phase === 'gone' && (
        <>
          <p className={REASON} role="alert">
            This proposal no longer exists: it was cleared after its block was removed, or this block came back with an older
            version of the page. The block shows its fallback.
          </p>
          {mayWrite && (
            <button type="button" className={SMALL_BUTTON} onClick={startEmpty}>Start an empty block here</button>
          )}
        </>
      )}
      {read.phase === 'ready' && (
        <>
          <p className={HINT} data-custom-code-proposal-source="">
            {read.proposal.source === 'import' ? 'Proposed by import' : 'Proposed by an agent'}, not active. Read the code before accepting it:
            once accepted it runs on the published page, in its sandboxed frame.
          </p>
          <p className="text-[12px] text-foreground">
            <span className="text-muted-foreground">Title: </span>{read.proposal.title}
          </p>
          {read.proposal.declaration && (
            <p className={HINT}>{describeDeclaration(read.proposal.declaration, nameOf)}</p>
          )}
          <p className={HINT} data-custom-code-proposal-size="">
            {facts.lines} lines, the longest {facts.longest} characters,{' '}
            {sizeInWords(utf8ByteLength(read.proposal.document))}. Long lines wrap; read all of it, the box scrolls.
          </p>
          {hidden > 0 && (
            <p className={REASON} role="alert">
              The code holds invisible characters, marked as U+ and a number. They can make code read differently from how it
              runs, so read the marked places closely before accepting.
            </p>
          )}
          <pre
            tabIndex={0}
            aria-label={`Proposed code of ${read.proposal.title}`}
            className={`${whole ? '' : 'max-h-64 '}overflow-auto whitespace-pre-wrap break-all rounded-[6px] border border-border bg-muted/40 p-2 text-[11px] leading-4 text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand`}
          >
            {shown}
          </pre>
          <button type="button" className={SMALL_BUTTON} aria-pressed={whole} onClick={() => setWhole((on) => !on)}>
            {whole ? 'Show the code in a scrolling box' : 'Show the whole code'}
          </button>
          {mayWrite && read.proposal.sha256 && (
            <button
              type="button"
              className={SMALL_BUTTON}
              aria-disabled={running || undefined}
              onClick={() => void accept(read.proposal)}
            >
              {running ? 'Accepting…' : 'Accept'}
            </button>
          )}
          {mayWrite && !read.proposal.sha256 && (
            <p className={REASON} role="alert">The proposal&apos;s declaration cannot be read, so it cannot be accepted. Ask for it to be proposed again.</p>
          )}
        </>
      )}
      {outcome && (
        <p className={outcome.kind === 'done' ? HINT : REASON} role={outcome.kind === 'done' ? 'status' : 'alert'}>{outcome.text}</p>
      )}
    </div>
  );
});
ProposalReview.displayName = 'ProposalReview';
