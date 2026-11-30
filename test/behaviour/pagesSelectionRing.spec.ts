// The selection outline of a row in the Pages list is whole (reported 2026-11-29: on the
// first page the top line was cut off). The ring is a box shadow outside the row, and the
// list is a scroll container, which clips whatever a row paints outside the list's box. So
// the list needs room on every side, at rest and wherever the browser itself scrolls a row
// to. The real editor, bundled for a plain page (test/score/lib/canvasBundle.ts), in real
// Chromium and WebKit: jsdom has no layout and no paint, so it could not see this.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { chromium, webkit, type Browser, type BrowserType, type Page } from 'playwright';
import { PNG } from 'pngjs';
import fs from 'node:fs';
import path from 'node:path';
import { bundleEditor, openBundle } from '../score/lib/canvasBundle';

const ENGINES: [string, BrowserType][] = [['chromium', chromium], ['webkit', webkit]];

/** Where to leave screenshots of what was measured, for a person to look at; none when unset. */
const SHOTS = process.env.PAGES_RING_SHOTS;

let bundle: string;

beforeAll(async () => {
  bundle = await bundleEditor('test/score/canvas/entry.tsx', 'pages-ring-bundle');
}, 120_000);

interface RowBox {
  /** The room between the row and the edge of the box that clips it, in pixels. */
  room: { top: number; right: number; bottom: number; left: number };
  /** How far the ring's solid part and its halo reach outside the row. */
  reach: number;
  rect: { x: number; y: number; width: number; height: number };
}

/**
 * How far an element's outline reaches outside it, from the shadow the browser computed: each
 * shadow is "color x y blur spread", and the ones without blur are the outline.
 */
function reachOfShadow(element: Element): number {
  const shadows = getComputedStyle(element).boxShadow.split(/,(?![^(]*\))/);
  return Math.max(
    ...shadows.map((shadow) => {
      const lengths = shadow.replace(/[a-z]+\([^)]*\)/g, '').match(/-?[\d.]+px/g)?.map(parseFloat) ?? [];
      return lengths.length === 4 && lengths[2] === 0 ? lengths[3] : 0;
    }),
  );
}

/** The row's box against the list that clips it, and its ring as the browser computed it. */
async function measure(page: Page, index: number): Promise<RowBox> {
  const locator = page.locator('[data-testid^="page-row-"]').nth(index);
  const reach = await locator.evaluate(reachOfShadow);
  const box = await locator.evaluate((row) => {
    const list = row.parentElement as HTMLElement;
    const r = row.getBoundingClientRect();
    const l = list.getBoundingClientRect();
    // The clip is the list's padding box, less its scrollbar.
    const top = l.top + list.clientTop;
    const left = l.left + list.clientLeft;
    return {
      room: {
        top: r.top - top,
        right: left + list.clientWidth - r.right,
        bottom: top + list.clientHeight - r.bottom,
        left: r.left - left,
      },
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
    };
  });
  return { ...box, reach };
}

function expectWhole(box: RowBox, what: string) {
  for (const [side, room] of Object.entries(box.room)) {
    // Half a pixel for fractional layout.
    expect(room, `${what}: room on the ${side} for a ${box.reach}px ring`).toBeGreaterThanOrEqual(box.reach - 0.5);
  }
}

/** The painted proof: the ring's one pixel line is there above the row as it is below it. */
async function expectPaintedEdges(page: Page, box: RowBox, what: string, shot: string) {
  const { x, y, width, height } = box.rect;
  const clip = { x: Math.floor(x) - 4, y: Math.floor(y) - 6, width: Math.ceil(width) + 8, height: Math.ceil(height) + 12 };
  const buffer = await page.screenshot({ clip, animations: 'disabled' });
  if (SHOTS) {
    fs.mkdirSync(SHOTS, { recursive: true });
    // The sidebar around it too, to look at.
    await page.screenshot({ path: path.join(SHOTS, `${shot}-sidebar.png`), clip: { x: 0, y: 0, width: 360, height: 420 } });
    fs.writeFileSync(path.join(SHOTS, `${shot}.png`), buffer);
  }
  const png = PNG.sync.read(buffer);
  const green = (px: number, py: number) => {
    const at = (png.width * py + px) * 4;
    return png.data[at + 1] - png.data[at];
  };
  const middle = Math.round(png.width / 2);
  const above = Math.round(y - clip.y) - 1;
  const below = Math.round(y + height - clip.y);
  // The bottom line is the positive control: it was never cut off.
  expect(green(middle, below), `${what}: the line under the row`).toBeGreaterThan(60);
  expect(green(middle, above), `${what}: the line over the row`).toBeGreaterThan(60);
}

describe.each(ENGINES)('the Pages selection outline in %s', (name, engine) => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await engine.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  /** The editor with `count` pages in all, some with names too long for any sidebar width. */
  async function mount(count: number, colorScheme: 'light' | 'dark' = 'dark') {
    // `https:` because a new page needs `crypto.randomUUID`, which a plain `http:` page lacks.
    const { page, crashes } = await openBundle(browser, bundle, { colorScheme }, undefined, 'https://canvas-probe.local');
    // The harness's 1.5 s is short for a cold engine's first mount.
    page.setDefaultTimeout(15_000);
    const rows = page.locator('[data-testid^="page-row-"]');
    await rows.first().waitFor();
    const missing = count - (await rows.count());
    for (let i = 0; i < missing; i += 1) {
      await page.evaluate(
        (title) => (window as unknown as { __editor: { addPage: (t: string) => string } }).__editor.addPage(title),
        i % 2 ? `A page with a very long name that cannot fit ${i}` : `Page ${i}`,
      );
    }
    await expect.poll(() => rows.count()).toBeGreaterThanOrEqual(count);
    return { page, crashes, rows };
  }

  const select = async (page: Page, index: number) => {
    const button = page.locator('[data-testid^="page-row-"]').nth(index).locator('button').first();
    await button.click();
    await expect.poll(() => button.getAttribute('aria-current')).toBe('page');
    // The pointer leaves, so no hover paint is measured, and the colour transition ends.
    await page.mouse.move(1200, 900);
    await page.waitForTimeout(250);
  };

  // With three pages or fewer there is no search box and the list sits under the header.
  it.each([[3, 'dark'], [14, 'dark'], [14, 'light']] as const)('is whole on the first row at the top of a list of at least %i pages, %s', async (count, scheme) => {
    const { page, crashes, rows } = await mount(count, scheme);
    // Both layouts above the list are really asked: with the search box, and without it.
    if (count === 3) expect(await rows.count()).toBe(3);
    expect(await page.getByPlaceholder('Search pages...').count()).toBe(count > 3 ? 1 : 0);
    await select(page, 0);
    const box = await measure(page, 0);
    expect(box.reach).toBeGreaterThanOrEqual(3);
    await expectPaintedEdges(page, box, 'first row', `${name}-first-of-${count}-${scheme}`);
    expectWhole(box, 'first row');
    expect(crashes).toEqual([]);
    await page.close();
  });

  it('keeps the rows where they were: flush with each other, straight under what is above the list', async () => {
    const { page, rows } = await mount(14);
    const boxes = () => rows.evaluateAll((all) => all.slice(0, 4).map((row) => JSON.stringify(row.getBoundingClientRect())));
    const searchBottom = await page.getByPlaceholder('Search pages...').evaluate((input) => (input.parentElement!.parentElement as HTMLElement).getBoundingClientRect().bottom);
    const first = (await measure(page, 0)).rect;
    expect(first.y).toBeCloseTo(searchBottom, 0);
    const before = await boxes();
    await select(page, 2);
    expect(await boxes()).toEqual(before);
    await select(page, 0);
    expect(await boxes()).toEqual(before);
    const second = (await measure(page, 1)).rect;
    expect(second.y).toBeCloseTo(first.y + first.height, 0);
    await page.close();
  });

  it('is whole on every row the keyboard walks to, down past the fold and back up', async () => {
    const { page, rows } = await mount(14);
    const count = await rows.count();
    const list = rows.first().locator('..');
    expect(await list.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true);
    await select(page, 0);

    // WebKit on a Mac moves the focus between buttons with Tab only with Alt held, as Safari does.
    const held = name === 'webkit' && process.platform === 'darwin' ? 'Alt+' : '';
    /** Moves the focus with real keys and the browser's own scrolling, to one row's button. */
    async function go(index: number, key: 'Tab' | 'Shift+Tab') {
      const target = rows.nth(index).locator('button').first();
      for (let presses = 0; presses < 8; presses += 1) {
        await page.keyboard.press(`${held}${key}`);
        if (await target.evaluate((el) => el === document.activeElement)) return;
      }
      throw new Error(`${key} did not reach row ${index}`);
    }

    /** The keyboard's own ring on arrival, then the selection ring once Enter chooses the row. */
    async function expectBothRings(index: number, what: string) {
      const button = rows.nth(index).locator('button').first();
      const focusReach = await button.evaluate(reachOfShadow);
      expect(focusReach, `${what}: a focus ring to measure`).toBeGreaterThanOrEqual(2);
      const focused = await measure(page, index);
      expectWhole({ ...focused, reach: focusReach }, `${what}, focused`);
      await page.keyboard.press('Enter');
      await expect.poll(() => button.getAttribute('aria-current')).toBe('page');
      await expect.poll(async () => (await measure(page, index)).reach).toBeGreaterThanOrEqual(3);
      expectWhole(await measure(page, index), `${what}, selected`);
    }

    await rows.first().locator('button').first().focus();
    for (let index = 1; index < count; index += 1) {
      await go(index, 'Tab');
      await expectBothRings(index, `row ${index} on the way down`);
    }
    expect(await list.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
    for (let index = count - 2; index >= 0; index -= 1) {
      await go(index, 'Shift+Tab');
      await expectBothRings(index, `row ${index} on the way up`);
    }
  }, 120_000);

  // A browser or assistive tool that scrolls only as far as it must puts the row at the very
  // edge of the list. (Chromium's own Tab centres the row instead, so the walk above cannot ask.)
  it('is whole on a middle row scrolled just to the top or the bottom edge', async () => {
    const { page, rows } = await mount(14);
    const list = rows.first().locator('..');
    await select(page, 7);
    for (const block of ['start', 'end'] as const) {
      await list.evaluate((el, to) => { el.scrollTop = to === 'start' ? 0 : el.scrollHeight; }, block);
      await rows.nth(7).evaluate((row, to) => row.scrollIntoView({ block: to }), block);
      const box = await measure(page, 7);
      expectWhole(box, `row 7 scrolled to the ${block}`);
      await expectPaintedEdges(page, box, `row 7 scrolled to the ${block}`, `${name}-middle-row-${block}`);
    }
    await page.close();
  });

  it('is whole on a later row chosen after scrolling to the end of the list', async () => {
    const { page, rows } = await mount(14);
    const last = (await rows.count()) - 1;
    await rows.first().locator('..').evaluate((el) => { el.scrollTop = el.scrollHeight; });
    await select(page, last);
    const box = await measure(page, last);
    expectWhole(box, 'last row');
    await expectPaintedEdges(page, box, 'last row', `${name}-last-after-scroll`);
    await page.close();
  });

  it('is whole in the narrowest sidebar, with a scrolling list and long names', async () => {
    const { page, rows } = await mount(14);
    const handle = page.getByRole('separator', { name: 'Resize sidebar' });
    await handle.focus();
    await page.keyboard.press('Home');
    await expect.poll(() => handle.getAttribute('aria-valuenow')).toBe(await handle.getAttribute('aria-valuemin'));
    await page.waitForTimeout(400);
    const list = rows.first().locator('..');
    expect(await list.evaluate((el) => el.scrollWidth - el.clientWidth), 'no sideways scrolling').toBe(0);
    // Row 2 has a long name, which truncates inside the row.
    for (const index of [0, 2]) {
      await select(page, index);
      const box = await measure(page, index);
      await expectPaintedEdges(page, box, `row ${index}, narrow`, `${name}-narrow-row-${index}`);
      expectWhole(box, `row ${index}, narrow`);
    }
    await page.close();
  });
});
