import { test, expect } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import type { ExhibitServer } from './server.mts';
import type { Fixture } from './versions.mts';
import { startExhibitServer } from './server.mts';

const page = (body: string): Fixture => ({
  title: 'Prices',
  kind: 'html',
  entry: 'index.html',
  files: {
    'index.html': `<!doctype html><html><head><style>
      * { box-sizing: border-box; margin: 0 }
      body { font: 16px sans-serif; height: 3000px; position: relative }
      #pro { position: absolute; left: 40px; top: 160px; width: 240px; height: 120px; background: #ddd }
      #list { position: absolute; left: 40px; top: 320px; width: 300px; height: 160px; overflow: auto }
      #list p { height: 60px }
    </style></head><body>${body}</body></html>`,
  },
});
const prices = `<section id="pro" class="card"><h2>Pro</h2><button onclick="this.textContent = 'Sold'">Buy</button></section>
  <div id="list">${Array.from({ length: 20 }, (_, i) => `<p id="row-${i}">Row ${i}</p>`).join('')}</div>`;

let server: ExhibitServer;

test.beforeAll(async () => {
  /** Builds what it serves, which takes longer than a test. */
  test.setTimeout(120_000);
  server = await startExhibitServer({
    port: 4287,
    panel: true,
    versions: {
      prices: page(prices),
      /** Notes are kept on these, so each test has its own. */
      shared: page(prices),
      sideways: page(prices),
      /** A bar that stays while the page scrolls, and a long list below it. */
      fixed: page(
        `${prices}<header id="bar" style="position: fixed; right: 0; top: 0; width: 200px; height: 60px; background: #cdf">Bar</header>`,
      ),
      /** No page, so it has no script of ours. */
      plain: {
        title: 'Notes',
        kind: 'html',
        entry: 'notes.txt',
        files: { 'notes.txt': Array.from({ length: 300 }, (_, i) => `Line ${i}`).join('\n') },
      },
      /** More buttons than are compared. */
      many: page(`<h2>Pro</h2>${'<button>Order</button>'.repeat(1_001)}`),
      /** The same words three times, and a name that is no selector. */
      twins: page(`<style>p,button{display:block;margin:0;height:80px;width:200px}</style>
        <button>Order</button><button>Order</button><button>Order</button><o:p>Pro</o:p>`),
      /** Wants the keyboard, all the time, from when it is told to. */
      greedy: page(`${prices}<input id="trap"><script>
        const trap = document.getElementById('trap');
        trap.addEventListener('input', () => { console.log('got ' + trap.value) });
        document.addEventListener('grab', () => {
          setInterval(() => { trap.blur(); trap.focus(); window.focus() }, 50);
        });
      </script>`),
    },
  });
});
test.afterAll(() => server.close());

const artifact = (tab: Page) => tab.frameLocator('iframe').frameLocator('iframe');
const button = (tab: Page, name: string | RegExp) => tab.getByRole('button', { name });
const notes = (tab: Page) => tab.getByRole('textbox', { name: /^Note for mark/ });

async function open(tab: Page, name: string): Promise<Locator> {
  await tab.goto(`${server.url}/panel/?state=shelved-${name}&mark`);
  await expect(artifact(tab).getByText('Pro')).toBeVisible();
  await button(tab, 'Mark for the agent').click();
  const sketch = tab.getByTestId('exhibit-sketch');
  await expect(sketch).toHaveClass(/touch-none/);
  return sketch;
}

async function drag(tab: Page, sketch: Locator, from: [number, number], to: [number, number]) {
  const box = await sketch.boundingBox();
  if (!box) {
    throw new Error('nothing to draw on');
  }
  await tab.mouse.move(box.x + from[0], box.y + from[1]);
  await tab.mouse.down();
  await tab.mouse.move(box.x + (from[0] + to[0]) / 2, box.y + (from[1] + to[1]) / 2);
  await tab.mouse.move(box.x + to[0], box.y + to[1]);
  await tab.mouse.up();
}

/** What the panel sent, and the message that it made. */
async function send(tab: Page) {
  const sent = tab.waitForRequest((request) => request.url().endsWith('/markup'));
  await button(tab, 'Add to message').click();
  const { marks, size } = (await sent).postDataJSON();
  return { marks, size, message: await tab.getByTestId('asked').innerText() };
}

/** How far the first mark, which is a chosen box, is from an element, in pixels. */
async function distance(tab: Page, id: string): Promise<number> {
  const target = await artifact(tab).locator(id).boundingBox();
  /** Its area, as the pen goes a little over the edges. */
  const mark = await tab.locator('[data-testid=exhibit-sketch] path').first().boundingBox();
  if (!target || !mark) {
    return Infinity;
  }
  return Math.max(Math.abs(target.x - mark.x), Math.abs(target.y - mark.y));
}

test('tells the agent which element a box is around', async ({ page: tab }) => {
  const sketch = await open(tab, 'prices');
  await button(tab, 'Box').click();
  await drag(tab, sketch, [36, 156], [284, 284]);
  await notes(tab).fill('Make this bigger');
  await expect(button(tab, /^Mark 1: Box Pro/)).toBeVisible();
  await button(tab, 'Point').click();
  await drag(tab, sketch, [60, 340], [60, 340]);
  await expect(button(tab, /^Mark 2: Point Row 0/)).toBeVisible();
  const { marks, message } = await send(tab);
  expect(marks).toMatchObject([
    { type: 'box', element: { name: 'section#pro.card' } },
    { type: 'pin', element: { name: 'p#row-0', text: 'Row 0' } },
  ]);
  expect(marks[0].inside).toContainEqual({ name: 'button', text: 'Buy' });
  expect(message).toContain('1. Make this bigger\n2. Marked without a note\n\n(markup mk_');
  /** Nothing of the page is in the words of the person. */
  expect(message).not.toContain('Row 0');
  await expect(sketch).toBeHidden();
});

test('says which one it is of several that look the same', async ({ page: tab }) => {
  const sketch = await open(tab, 'twins');
  const word = await artifact(tab).getByText('Pro').boundingBox();
  const area = await sketch.boundingBox();
  const [x, y] = [word!.x - area!.x + 5, word!.y - area!.y + 5];
  await button(tab, 'Point').click();
  await drag(tab, sketch, [60, 200], [60, 200]);
  await expect(button(tab, /^Mark 1: Point Order/)).toBeVisible();
  await drag(tab, sketch, [x, y], [x, y]);
  await expect(button(tab, /^Mark 2: Point Pro/)).toBeVisible();
  const { marks } = await send(tab);
  expect(marks.map(({ element }) => element)).toEqual([
    { name: 'button (3 of 3)', text: 'Order' },
    { name: 'o:p', text: 'Pro' },
  ]);
});

test('keeps a mark on its element while the page scrolls and the panel changes', async ({
  page: tab,
}) => {
  const sketch = await open(tab, 'prices');
  await button(tab, 'Box').click();
  await drag(tab, sketch, [40, 160], [280, 280]);
  await expect(notes(tab)).toBeFocused();
  expect(await distance(tab, '#pro')).toBeLessThan(5);

  await drag(tab, sketch, [500, 100], [500, 100]);
  const box = await sketch.boundingBox();
  await tab.mouse.move((box?.x ?? 0) + 500, (box?.y ?? 0) + 60);
  await tab.mouse.wheel(0, 90);
  await expect
    .poll(async () => (await artifact(tab).locator('#pro').boundingBox())?.y)
    .toBeLessThan((box?.y ?? 0) + 100);
  await expect.poll(() => distance(tab, '#pro')).toBeLessThan(5);

  const { width, height } = tab.viewportSize() ?? { width: 1280, height: 720 };
  await tab.setViewportSize({ width: width - 400, height });
  await expect.poll(async () => (await sketch.boundingBox())?.width).toBeLessThan(700);
  await expect.poll(() => distance(tab, '#pro')).toBeLessThan(5);
});

test('keeps a mark on a row of a list that scrolls in the page', async ({ page: tab }) => {
  const sketch = await open(tab, 'prices');
  await button(tab, 'Box').click();
  await drag(tab, sketch, [42, 382], [320, 438]);
  await expect(button(tab, /^Mark 1: Box Row 1/)).toBeVisible();
  const before = await distance(tab, '#row-1');
  const box = await sketch.boundingBox();
  await tab.mouse.move((box?.x ?? 0) + 100, (box?.y ?? 0) + 400);
  await tab.mouse.wheel(0, 40);
  const top = async () => (await artifact(tab).locator('#row-1').boundingBox())?.y ?? 0;
  await expect.poll(top).toBeLessThan((box?.y ?? 0) + 350);
  await expect.poll(() => distance(tab, '#row-1')).toBeLessThan(before + 2);
});

test('keeps a mark on what stays in its place while the page scrolls', async ({ page: tab }) => {
  const sketch = await open(tab, 'fixed');
  const [bar, area] = [
    await artifact(tab).locator('#bar').boundingBox(),
    await sketch.boundingBox(),
  ];
  const [x, y] = [bar!.x - area!.x, bar!.y - area!.y];
  await button(tab, 'Box').click();
  await drag(tab, sketch, [x + 2, y + 2], [x + 180, y + 58]);
  await expect(button(tab, /^Mark 1: Box Bar/)).toBeVisible();
  const before = await distance(tab, '#bar');
  await tab.mouse.move(area!.x + 100, area!.y + 200);
  await tab.mouse.wheel(0, 120);
  await expect
    .poll(async () => (await artifact(tab).locator('#pro').boundingBox())?.y)
    .toBeLessThan(area!.y + 100);
  await expect.poll(() => distance(tab, '#bar')).toBeLessThan(before + 2);
});

test('keeps a note on what stays in its place while the page scrolls', async ({ page: tab }) => {
  await tab.goto(`${server.url}/panel/?state=shelved-fixed&mark&notes`);
  await expect(artifact(tab).locator('#bar')).toBeVisible();
  const down = () =>
    artifact(tab)
      .locator('body')
      .evaluate(() => window.scrollTo(0, 120));
  await down();
  await button(tab, 'Mark for the agent').click();
  const sketch = sketchOf(tab);
  await expect(sketch).toHaveClass(/touch-none/);
  await settled(tab);
  const [bar, area] = [await place(tab, '#bar'), await sketch.boundingBox()];
  const [x, y] = [bar.x - area!.x, bar.y - area!.y];
  await button(tab, 'Box').click();
  await drag(tab, sketch, [x + 2, y + 2], [x + 180, y + 58]);
  await expect(button(tab, /^Mark 1: Box Bar/)).toBeVisible();
  const before = await distance(tab, '#bar');
  const sent = tab.waitForRequest((request) => request.url().endsWith('/notes'));
  await button(tab, 'Keep on artifact').click();
  expect((await sent).postDataJSON().marks).toMatchObject([{ isFixed: true, scroll: 0 }]);
  await tab.reload();
  await expect(artifact(tab).locator('#bar')).toBeVisible();
  await button(tab, 'Notes').click();
  await expect.poll(() => distance(tab, '#bar')).toBeLessThan(before + 5);
  await down();
  await settled(tab);
  await expect.poll(() => distance(tab, '#bar')).toBeLessThan(before + 5);
});

test('counts no elements that look the same among very many', async ({ page: tab }) => {
  const sketch = await open(tab, 'many');
  const first = await artifact(tab).getByText('Order').first().boundingBox();
  const area = await sketch.boundingBox();
  const at: [number, number] = [first!.x - area!.x + 5, first!.y - area!.y + 5];
  await button(tab, 'Point').click();
  await drag(tab, sketch, at, at);
  await expect(button(tab, /^Mark 1: Point Order/)).toBeVisible();
  expect((await send(tab)).marks[0].element).toEqual({ name: 'button', text: 'Order' });
});

test('can be scrolled to a line of a plain text before it is marked', async ({ page: tab }) => {
  await tab.goto(`${server.url}/panel/?state=shelved-plain&mark`);
  await expect(artifact(tab).getByText('Line 0')).toBeVisible();
  await button(tab, 'Mark for the agent').click();
  const use = button(tab, 'Click and scroll the page');
  await use.click();
  /**
   * The Chromium that Playwright runs without a window sends the wheel nowhere after `inert` has
   * ended, until the frame has another size. Browsers that people use do not need this.
   */
  await tab.setViewportSize({ width: 1200, height: 700 });
  const sketch = tab.getByTestId('exhibit-sketch');
  const area = await sketch.boundingBox();
  await tab.mouse.move(area!.x + 100, area!.y + 100);
  const top = () =>
    artifact(tab)
      .locator('html')
      .evaluate(() => window.scrollY);
  await expect
    .poll(async () => {
      await tab.mouse.wheel(0, 300);
      return top();
    })
    .toBeGreaterThan(1_000);
  await button(tab, 'Point').click();
  await drag(tab, sketch, [60, 100], [60, 100]);
  await notes(tab).fill('This line');
  await expect(use).toHaveAttribute('aria-disabled', 'true');
  expect((await send(tab)).message).toContain('1. This line');
});

test('is there for the keyboard alone', async ({ page: tab }) => {
  await open(tab, 'prices');
  await button(tab, 'Note on a place').press('Enter');
  const item = tab.getByRole('menuitem', { name: 'Buy', exact: true });
  await expect(item).toBeVisible();
  await expect(tab.getByRole('menuitem').first()).toBeFocused();
  await tab.keyboard.press('ArrowDown');
  await tab.keyboard.press('ArrowDown');
  await tab.keyboard.press('ArrowDown');
  await expect(item).toBeFocused();
  await tab.keyboard.press('Enter');
  await expect(notes(tab)).toBeFocused();
  await tab.keyboard.type('Green, please');
  const { marks, message } = await send(tab);
  expect(marks).toMatchObject([{ type: 'pin', element: { name: 'button', text: 'Buy' } }]);
  expect(message).toContain('1. Green, please');
});

test('closes a page that wants the keyboard, and keeps the notes', async ({ page: tab }) => {
  const got: string[] = [];
  tab.on('console', (message) => {
    if (message.text().startsWith('got ')) {
      got.push(message.text());
    }
  });
  const sketch = await open(tab, 'greedy');
  await button(tab, 'Point').click();
  await drag(tab, sketch, [500, 100], [500, 100]);
  await expect(notes(tab)).toBeFocused();
  await artifact(tab)
    .locator('body')
    .evaluate(() => document.dispatchEvent(new Event('grab')));
  await tab.keyboard.type('Not for the page', { delay: 60 });
  await tab.waitForTimeout(1_000);
  /** As behind any dialog: closed after the focus came back twice, with a letter each at most. */
  await expect(tab.getByText('The artifact is closed for now').first()).toBeAttached();
  expect(got.length).toBeLessThanOrEqual(3);
  await notes(tab).fill('Not for the page');
  expect((await send(tab)).message).toContain('1. Not for the page');
});

test('gives the page back for clicks, with its own cursor', async ({ page: tab }) => {
  const sketch = await open(tab, 'prices');
  /** What is on top there, and the cursor over it. */
  const over = () =>
    sketch.evaluate((drawing) => {
      const { left, top } = drawing.getBoundingClientRect();
      const element = document.elementFromPoint(left + 150, top + 300);
      return [element?.localName, element && getComputedStyle(element).cursor];
    });
  for (const tool of ['Pen', 'Box', 'Arrow', 'Point']) {
    await tab.getByRole('button', { name: tool, exact: true }).click();
    expect(await over()).toEqual(['svg', 'crosshair']);
  }
  await button(tab, 'Click and scroll the page').click();
  expect(await over()).toEqual(['iframe', 'auto']);
  await artifact(tab).locator('#pro button').click();
  await expect(artifact(tab).locator('#pro button')).toHaveText('Sold');
});

test('writes a note beside its place, on the page', async ({ page: tab }) => {
  const sketch = await open(tab, 'prices');
  await button(tab, 'Point').click();
  await drag(tab, sketch, [400, 200], [400, 200]);
  await notes(tab).fill('Add the plant names');
  const slip = sketch.getByText('Add the plant names');
  await expect(slip).toBeVisible();
  const [place, area] = [await slip.boundingBox(), await sketch.boundingBox()];
  if (!place || !area) {
    throw new Error('nothing to measure');
  }
  expect(place.x - area.x).toBeGreaterThan(411);
  expect(place.x - area.x).toBeLessThan(450);
  expect(Math.abs(place.y + place.height / 2 - area.y - 200)).toBeLessThan(8);
});

for (const [reducedMotion, count] of [
  ['no-preference', 1],
  ['reduce', 0],
] as const) {
  test(`moves nothing for who does not want it: ${reducedMotion}`, async ({ page: tab }) => {
    await tab.emulateMedia({ reducedMotion });
    const sketch = await open(tab, 'prices');
    await tab.evaluate(() => {
      document.addEventListener('animationstart', ({ target }) => {
        if (target instanceof SVGElement) {
          document.body.dataset.moved = `${Number(document.body.dataset.moved ?? 0) + 1}`;
        }
      });
    });
    await button(tab, 'Box').click();
    await drag(tab, sketch, [40, 160], [280, 280]);
    await expect(sketch.locator('[data-mark="1"]')).toBeVisible();
    await tab.waitForTimeout(300);
    expect(await tab.evaluate(() => Number(document.body.dataset.moved ?? 0))).toBe(count);
  });
}

const sketchOf = (tab: Page) => tab.getByTestId('exhibit-sketch');
/** Nothing can be drawn while the page moves, and for a moment after. */
const settled = (tab: Page) => tab.waitForTimeout(600);
const place = async (tab: Page, id: string) =>
  (await artifact(tab).locator(id).boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };

test('shows what one person kept in the same places to another with a smaller panel', async ({
  page: tab,
  context,
}) => {
  await tab.goto(`${server.url}/panel/?state=shelved-shared&mark&notes`);
  await expect(artifact(tab).getByText('Pro')).toBeVisible();
  await button(tab, 'Mark for the agent').click();
  const sketch = sketchOf(tab);
  await expect(sketch).toHaveClass(/touch-none/);
  await button(tab, 'Box').click();
  await drag(tab, sketch, [40, 160], [280, 280]);
  await notes(tab).fill('Make this bigger');
  await expect(button(tab, /^Mark 1: Box Pro/)).toBeVisible();
  /** Far down, so that the other person does not see it at first. No multiple of 8. */
  await artifact(tab)
    .locator('body')
    .evaluate(() => window.scrollTo(0, 1_203));
  await settled(tab);
  await button(tab, 'Point').click();
  await drag(tab, sketch, [200, 100], [200, 100]);
  await notes(tab).nth(1).fill('Empty here');
  const sent = tab.waitForRequest((request) => request.url().endsWith('/notes'));
  await button(tab, 'Keep on artifact').click();
  const { marks } = (await sent).postDataJSON();
  expect(marks).toMatchObject([{ scroll: 0 }, { scroll: 1_200 }]);
  /** No word of the page, only of the person. */
  expect(JSON.stringify(marks)).not.toMatch(/Pro|card|section/);
  await expect(tab.getByRole('region', { name: 'Notes' })).toBeVisible();

  const other = await context.newPage();
  await other.setViewportSize({ width: 800, height: 700 });
  const asked: string[] = [];
  other.on('request', (request) => asked.push(new URL(request.url()).pathname));
  await other.goto(`${server.url}/panel/?state=shelved-shared&mark&notes`);
  await expect(artifact(other).getByText('Pro')).toBeVisible();
  await expect(button(other, 'Notes')).toBeVisible();
  const lists = () => asked.filter((path) => path.endsWith('/notes')).length;
  expect(asked.some((path) => path.endsWith('/view'))).toBe(true);
  expect(lists()).toBe(0);
  await button(other, 'Notes').click();
  await expect.poll(lists).toBe(1);
  await button(other, /Empty here/).click();
  await expect
    .poll(async () => (await sketchOf(other).locator('[data-mark="2"]').boundingBox())?.y)
    .toBeGreaterThan(0);
  await button(other, /Make this bigger/).click();
  await expect.poll(() => distance(other, '#pro')).toBeLessThan(6);
  const [pro, whole] = [await place(other, '#pro'), await sketchOf(other).boundingBox()];
  expect(pro.width).toBeLessThan(230);
  expect(whole!.width).toBeLessThanOrEqual(800);

  /** What is there is read from the page of whoever asks the agent. */
  const { marks: told, message } = await send(other);
  expect(told).toMatchObject([
    { type: 'box', element: { name: 'section#pro.card' } },
    { type: 'pin', element: { name: 'body' } },
  ]);
  expect(message).toContain('1. Ana: "Make this bigger"\n2. Ana: "Empty here"\n\n(markup mk_');
});

test('keeps a note on a row of a list in its place, and forgets one that is deleted', async ({
  page: tab,
}) => {
  await tab.goto(`${server.url}/panel/?state=shelved-sideways&mark&notes`);
  await expect(artifact(tab).getByText('Pro')).toBeVisible();
  await button(tab, 'Mark for the agent').click();
  const sketch = sketchOf(tab);
  await expect(sketch).toHaveClass(/touch-none/);
  await artifact(tab)
    .locator('#list')
    .evaluate((list) => list.scrollTo(0, 400));
  await settled(tab);
  await button(tab, 'Box').click();
  await drag(tab, sketch, [42, 342], [320, 398]);
  await expect(button(tab, /^Mark 1: Box Row 7/)).toBeVisible();
  const before = await distance(tab, '#row-7');
  await button(tab, 'Keep on artifact').click();
  await tab.reload();
  await expect(artifact(tab).getByText('Pro')).toBeVisible();
  await button(tab, 'Notes').click();
  await button(tab, /Marked without a note/).click();
  await expect.poll(() => distance(tab, '#row-7')).toBeLessThan(before + 5);
  await button(tab, 'Delete note 1').click();
  await tab.getByRole('dialog').getByRole('button', { name: 'Delete' }).click();
  await expect(button(tab, /Marked without a note/)).toBeHidden();
  await expect(tab.locator('[data-testid=exhibit-sketch] path')).toHaveCount(0);
  await tab.getByRole('region', { name: 'Notes' }).getByRole('button', { name: 'Close' }).click();
  await expect(button(tab, 'Mark for the agent')).toBeVisible();
});
