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

/** How far the drawing of the first mark is from an element, in pixels. */
async function distance(tab: Page, id: string): Promise<number> {
  const target = await artifact(tab).locator(id).boundingBox();
  const mark = await tab.locator('[data-testid=exhibit-sketch] path').last().boundingBox();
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

test('gives the page back for the hand', async ({ page: tab }) => {
  await open(tab, 'prices');
  await button(tab, 'Use the page').click();
  await artifact(tab).locator('#pro button').click();
  await expect(artifact(tab).locator('#pro button')).toHaveText('Sold');
});
