import { expect, test, devices } from '@playwright/test';
import type { Page } from '@playwright/test';
import {
  MOCK_ENDPOINTS,
  MOCK_REPLY_TEXT,
  NEW_CHAT_PATH,
  messagesView,
  mockReply,
  selectMockEndpoint,
  sendMessage,
} from './helpers';

test.describe.configure({ mode: 'parallel' });

type SelectionTarget = {
  /** Needle whose first character begins the range. */
  from: string;
  /** Needle whose last character ends it, when the range spans two messages. */
  to?: string;
  /** Place the range on the document selection rather than only measuring it. */
  select?: boolean;
  /** Dispatch the `mouseup` `SelectionMenu` listens for once the range is placed. */
  emitMouseUp?: boolean;
};

/**
 * Resolve a needle — or a pair of them spanning two messages — to a DOM Range
 * inside the most recent `.message-render` containing it, optionally placing it
 * on the document selection, and return the viewport midpoint of its first
 * word.
 *
 * The lookup matches each message's *flattened* text rather than one text node,
 * because a needle is routinely spread over several: while a reply streams, the
 * smooth-streaming fade wraps every word of the animated message in its own
 * `<span>`, so `E2E opening paragraph` lives in three sibling text nodes until
 * the turn settles and the blocks re-render unwrapped. Flattening concatenates
 * exactly what `textContent` reports — the string the host was located by — and
 * the match's offsets are mapped back onto the nodes they came from, so every
 * gesture here works in both DOMs instead of throwing for the entire window in
 * which the reply is fully readable but not yet settled.
 */
function resolveSelection(page: Page, target: SelectionTarget) {
  return page.evaluate(({ from, to, select, emitMouseUp }) => {
    type TextRun = { node: Node; start: number };

    /** Text nodes of `host` in document order, each with its offset into the
     *  host's text — the concatenation is exactly `host.textContent`. */
    const flatten = (host: Element) => {
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      const runs: TextRun[] = [];
      let text = '';
      for (let node = walker.nextNode(); node != null; node = walker.nextNode()) {
        const value = node.nodeValue ?? '';
        if (value === '') {
          continue;
        }
        runs.push({ node, start: text.length });
        text += value;
      }
      return { runs, text };
    };

    /** Range boundary for a flattened offset, by binary search: a streaming
     *  paragraph carries one text node per word, so this is not a short list. */
    const boundaryAt = (runs: TextRun[], offset: number) => {
      let low = 0;
      let high = runs.length - 1;
      let found = 0;
      while (low <= high) {
        const mid = (low + high) >> 1;
        if (runs[mid].start <= offset) {
          found = mid;
          low = mid + 1;
        } else {
          high = mid - 1;
        }
      }
      return { node: runs[found].node, offset: offset - runs[found].start };
    };

    const locate = (needle: string) => {
      const renders = Array.from(document.querySelectorAll('.message-render'));
      const host = [...renders].reverse().find((el) => (el.textContent ?? '').includes(needle));
      if (!host) {
        throw new Error(`No message contains: ${needle}`);
      }
      const { runs, text } = flatten(host);
      const index = text.indexOf(needle);
      if (index === -1) {
        throw new Error(`No text node contains: ${needle}`);
      }
      return { runs, index };
    };

    const head = locate(from);
    const tail = to == null ? head : locate(to);
    const start = boundaryAt(head.runs, head.index);
    const end = boundaryAt(tail.runs, tail.index + (to ?? from).length);

    const range = document.createRange();
    range.setStart(start.node, start.offset);
    range.setEnd(end.node, end.offset);
    if (select === true) {
      const selection = window.getSelection();
      if (!selection) {
        throw new Error('Selection API unavailable');
      }
      selection.removeAllRanges();
      selection.addRange(range);
      if (emitMouseUp === true) {
        document.dispatchEvent(new MouseEvent('mouseup', { bubbles: true }));
      }
    }

    const firstWord = from.match(/^\S+/)?.[0] ?? from;
    const afterFirst = boundaryAt(head.runs, head.index + firstWord.length);
    const wordRange = document.createRange();
    wordRange.setStart(start.node, start.offset);
    wordRange.setEnd(afterFirst.node, afterFirst.offset);
    const box = [...wordRange.getClientRects()].find((rect) => rect.width > 0 && rect.height > 0);
    if (!box) {
      throw new Error(`No visible text rect contains: ${from}`);
    }
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
  }, target);
}

/** A word of the last reply under the message navigation and left of its marks, brought level
 *  with it, or null when no line wraps that way. */
function wordBesideMarks(page: Page) {
  return page.evaluate(() => {
    const column = document.querySelector('[data-message-nav-column]');
    const reply = [...document.querySelectorAll('.message-render')].pop();
    if (!column || !reply) {
      return null;
    }
    const { left, right } = column.getBoundingClientRect();
    const walker = document.createTreeWalker(reply, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      for (const match of (node.nodeValue ?? '').matchAll(/[a-z0-9]{3,}/gi)) {
        const range = document.createRange();
        range.setStart(node, match.index);
        range.setEnd(node, match.index + match[0].length);
        const at = range.getBoundingClientRect();
        const x = at.x + at.width / 2;
        if (at.height === 0 || x < left + 4 || x > right - 28) {
          continue;
        }
        node.parentElement?.scrollIntoView({ block: 'center' });
        const now = range.getBoundingClientRect();
        const rail = column.getBoundingClientRect();
        if (now.top > rail.top && now.bottom < rail.bottom) {
          return { x, y: now.y + now.height / 2, text: match[0] };
        }
      }
    }
    return null;
  });
}

/**
 * Place a real DOM Selection over `needle` inside the most recent
 * `.message-render` that contains it, then dispatch `mouseup` so the
 * `SelectionMenu` listener fires — the deterministic equivalent of a user
 * drag-selecting that text to summon the menu.
 *
 * Pass `emitMouseUp: false` to model a touch selection instead: phones deliver
 * a long-press (and every native handle drag) as a bare `selectionchange` with
 * no mouse event anywhere in the sequence, which is the whole reason the popup
 * needs a mouse-less path.
 */
async function selectMessageText(page: Page, needle: string, emitMouseUp = true) {
  await resolveSelection(page, { from: needle, select: true, emitMouseUp });
}

/**
 * Viewport coordinates of the first word of `needle` inside the most
 * recent message containing it. Measuring the `needle` text node itself (not
 * the first text node in `.message-render`, which may be a `select-none`
 * screen-reader/model-label header) keeps the gesture on the actual reply word,
 * not metadata or whitespace. The first whole word (not a one-character
 * caret-edge range) keeps the click inside a glyph across font and layout
 * differences.
 */
function measureNeedle(page: Page, needle: string) {
  return resolveSelection(page, { from: needle });
}

/**
 * Double-click the first word of `needle` using native mouse events. Unlike
 * `selectMessageText` (a programmatic Range), this exercises the browser's own
 * double-click word selection — the path the `dblclick` listener guards.
 */
async function doubleClickWord(page: Page, needle: string) {
  const point = await measureNeedle(page, needle);
  await page.mouse.dblclick(point.x, point.y);
}

/**
 * Wait for the turn to settle before selecting text inside its reply.
 *
 * Distinct from the settle window `SelectionMenu` applies to a *selection*: this
 * is the reply itself still streaming. It streams as per-word `<span>`s, and the
 * commit that ends the turn re-renders its blocks unwrapped, replacing every text
 * node a range could point at. The popup selects the same words again, but a script that
 * straddles that commit can place its own range on nodes that are already gone.
 *
 * `sendMessage` resolves on the stream *response*, and the reply's words being
 * visible (or its text holding still, which it does before the commit) says
 * nothing about that commit. The stop control leaving does: it goes in the same one.
 */
async function waitForReplyToSettle(page: Page) {
  await expect(page.getByRole('button', { name: 'Stop generating' })).toBeHidden({
    timeout: 20000,
  });
}

/**
 * Triple-click the block containing `needle` with native mouse events, which
 * makes Chromium select that whole block and park the selection's far boundary
 * at the start of the *next* one. For a message's closing block that boundary
 * lands outside `.message-render`, on the composer wrapper — the case that used
 * to suppress the popup even though no text outside the message was selected.
 */
async function tripleClickText(page: Page, needle: string) {
  const point = await measureNeedle(page, needle);
  await page.mouse.click(point.x, point.y, { clickCount: 3 });
}

/**
 * Select from inside one message through into the next, then `mouseup`. This is
 * a genuine cross-message drag — text outside the message really is selected —
 * and must never produce a quote, however the boundary clamping treats the
 * block-overhang cases around it.
 */
async function selectAcrossMessages(page: Page, fromNeedle: string, toNeedle: string) {
  await resolveSelection(page, { from: fromNeedle, to: toNeedle, select: true, emitMouseUp: true });
}

/**
 * How many messages the live selection actually covers.
 *
 * "No popup for a cross-message selection" only means anything while the
 * selection is still crossing messages: a re-render that swaps out the nodes a
 * range points at collapses it, and a collapsed selection keeps the popup away
 * for a reason that has nothing to do with the boundary clamping under test.
 */
function selectedMessageCount(page: Page) {
  return page.evaluate(() => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0 || selection.isCollapsed) {
      return 0;
    }
    const range = selection.getRangeAt(0);
    return Array.from(document.querySelectorAll('.message-render')).filter((element) =>
      range.intersectsNode(element),
    ).length;
  });
}

/** Viewport-relative bottom edge of the live selection. */
function selectionBottom(page: Page) {
  return page.evaluate(() => {
    const selection = window.getSelection();
    if (!selection || selection.rangeCount === 0) {
      return null;
    }
    return selection.getRangeAt(0).getBoundingClientRect().bottom;
  });
}

/**
 * Scroll the message list so the block containing `needle` sits at `fraction` of
 * the visible height, returning the signed distance moved.
 *
 * Specs move the selection between two *visible* positions rather than nudging
 * blindly by a pixel count. Blind nudges kept scrolling the selection under the
 * composer, where the popup correctly hides — real behaviour, but the opposite
 * of what a "popup follows the scroll" spec means to assert, and the chat's own
 * auto-scroll made where it landed unpredictable.
 *
 * The scroller is reached from the message itself rather than by querying
 * `.scrollbar-gutter-stable` directly: the nav and side panels carry that class
 * too, so a document-wide query can return a sidebar list that never scrolls —
 * which is exactly how these specs passed locally and moved 0px in CI. This
 * mirrors how the app resolves the same container (`MessageNav.tsx`).
 */
function scrollSelectionTo(page: Page, needle: string, fraction: number) {
  return page.evaluate(
    ({ text, at }) => {
      const renders = Array.from(document.querySelectorAll('.message-render'));
      const host = [...renders].reverse().find((el) => (el.textContent ?? '').includes(text));
      if (!host) {
        throw new Error(`No message contains: ${text}`);
      }
      const scroller = host.closest('.scrollbar-gutter-stable');
      if (!scroller) {
        throw new Error('Message is not inside a scroll container');
      }
      const room = scroller.scrollHeight - scroller.clientHeight;
      if (room <= 0) {
        throw new Error(
          `Message list does not overflow (scrollHeight ${scroller.scrollHeight}, clientHeight ${scroller.clientHeight})`,
        );
      }
      const blocks = Array.from(host.querySelectorAll('p, li, td, th, pre'));
      const target = blocks.find((el) => (el.textContent ?? '').includes(text)) ?? host;
      const targetBox = target.getBoundingClientRect();
      const scrollerBox = scroller.getBoundingClientRect();
      const wanted = scrollerBox.top + scrollerBox.height * at;
      const delta = targetBox.top + targetBox.height / 2 - wanted;
      const start = scroller.scrollTop;
      scroller.scrollTop = Math.min(room, Math.max(0, start + delta));
      return scroller.scrollTop - start;
    },
    { text: needle, at: fraction },
  );
}

const selectionMenu = (page: Page) => page.getByTestId('selection-menu');
const quoteButton = (page: Page) =>
  selectionMenu(page).getByRole('button', { name: 'Quote', exact: true });
/**
 * Bound for pressing the popup inside a `toPass` retry. A press has no timeout of its own, so
 * when the selection clears between the visibility check and the press (the commit that settles
 * the reply does it, see `waitForReplyToSettle`), the press waits for a popup that is gone and
 * spends the whole retry budget in one attempt. Failing it lets the next attempt select again.
 */
const POPUP_PRESS_TIMEOUT = 3000;
/** Where a reply to the quoted passage is typed. Enter adds the passage, with a reply or without. */
const replyField = (page: Page) => page.getByRole('textbox', { name: 'Write a reply' });
const pendingChips = (page: Page) => page.getByTestId('composer-chip-quote');
const messageQuotes = (page: Page) => messagesView(page).getByTestId('message-quotes');

/** A phone's context options, minus `defaultBrowserType` — Playwright refuses
 *  that one inside a describe group because it would force a separate worker,
 *  and this suite already runs on the Chromium it asks for. */
const PIXEL_5 = {
  userAgent: devices['Pixel 5'].userAgent,
  viewport: devices['Pixel 5'].viewport,
  deviceScaleFactor: devices['Pixel 5'].deviceScaleFactor,
  isMobile: devices['Pixel 5'].isMobile,
  hasTouch: devices['Pixel 5'].hasTouch,
};

/** Prompt whose mock reply renders as several paragraphs, so a spec can act on
 *  the message's *closing* block and can scroll a reply taller than a phone. */
const PARAGRAPHS_PROMPT = 'E2E_PARAGRAPHS_REPLY';
const OPENING_PARAGRAPH = 'E2E opening paragraph';
const STREAMING_PROMPT = 'E2E_STREAMING_MARKDOWN_REPLY';
const STREAMING_OPENING = 'E2E streaming opening';
const CLOSING_PARAGRAPH = 'E2E closing paragraph';
/** Sits inside `.markdown-table-wrapper`, a scroll container nested in the message. */
const TABLE_CELL = 'E2E table cell text';
/** Comfortably longer than the component's 300ms selection-settle interval. */
const SETTLE_OBSERVATION_MS = 1500;

/** Seed a conversation whose latest reply has several paragraphs. */
async function seedParagraphReply(page: Page) {
  await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
  await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
  const response = await sendMessage(page, PARAGRAPHS_PROMPT);
  expect(response.ok()).toBeTruthy();
  await expect(messagesView(page).getByText(CLOSING_PARAGRAPH)).toBeVisible({ timeout: 20000 });
  await waitForReplyToSettle(page);
}

/** The mock model echoes this when a blockquote containing the token reached the prompt. */
const QUOTE_ASSERTION_PASSED = 'E2E quote assertion passed: reply';

/**
 * Select `needle` inside a message and add it as a quote, asserting the pending
 * chip count reaches `expectedCount`. The turn settles first, so the select never
 * straddles the commit that replaces the reply's text nodes. Retried as a unit
 * after that: a pending selection is still dismissed on a scroll or layout shift,
 * which is correct UX but races with a scripted select+click — `toPass` re-runs
 * the select+click until the chip commits. Dedup keeps re-runs idempotent.
 */
async function addQuote(page: Page, needle: string, expectedCount: number) {
  await waitForReplyToSettle(page);
  await expect(async () => {
    await selectMessageText(page, needle);
    const button = quoteButton(page);
    await expect(button).toBeVisible({ timeout: 3000 });
    await button.click({ timeout: POPUP_PRESS_TIMEOUT });
    await replyField(page).press('Enter', { timeout: POPUP_PRESS_TIMEOUT });
    await expect(pendingChips(page)).toHaveCount(expectedCount);
  }).toPass({ timeout: 30000 });
}

test.describe('quote references', () => {
  test('merges a quoted excerpt into the model turn, pins it to the message, and persists across reload @scenario:quoted-excerpt-reaches-the-model-and-persists', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    // Seed an assistant reply to quote.
    let response = await sendMessage(page, 'seed for quote');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });

    // Select the reply text -> popup -> chip above the composer.
    await addQuote(page, MOCK_REPLY_TEXT, 1);
    await expect(pendingChips(page)).toContainText(MOCK_REPLY_TEXT);

    // Send a turn that asks the mock model to confirm the quote reached the prompt.
    response = await sendMessage(page, 'E2E_ASSERT_QUOTE:reply');
    expect(response.ok()).toBeTruthy();

    // The model received the merged blockquote (verified server-side by the mock).
    await expect(messagesView(page).getByText(QUOTE_ASSERTION_PASSED)).toBeVisible({
      timeout: 20000,
    });
    // Pending chips drained; the reference is pinned to the sent user message.
    await expect(pendingChips(page)).toHaveCount(0);
    await expect(messageQuotes(page)).toContainText(MOCK_REPLY_TEXT);

    // Round-trips through the DB: still pinned after reload.
    await expect(page).toHaveURL(/\/c\/(?!new)/, { timeout: 15000 });
    const conversationUrl = page.url();
    await page.reload({ timeout: 10000 });
    await expect(page).toHaveURL(conversationUrl);
    await expect(messageQuotes(page)).toContainText(MOCK_REPLY_TEXT);
  });

  test('summons the popup from a native double-click word selection', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const response = await sendMessage(page, 'seed for dblclick');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await waitForReplyToSettle(page);

    // A real double-click selects the word under the cursor. Chromium commits
    // that selection on `dblclick`, AFTER `mouseup` fires, so only a `dblclick`
    // listener catches it — a programmatic Range (the other tests) would bypass
    // this path entirely. Retried as a unit: auto-scroll can clear a fresh
    // selection, which races the scripted double-click.
    await expect(async () => {
      await doubleClickWord(page, MOCK_REPLY_TEXT);
      const button = quoteButton(page);
      await expect(button).toBeVisible({ timeout: 3000 });
      await button.click({ timeout: POPUP_PRESS_TIMEOUT });
      await replyField(page).press('Enter', { timeout: POPUP_PRESS_TIMEOUT });
      await expect(pendingChips(page)).toHaveCount(1);
    }).toPass({ timeout: 30000 });

    // The quoted excerpt is a word from the reply, not empty.
    await expect(pendingChips(page)).toContainText(/E2E|mock|reply/i);
  });

  test("summons the popup from a triple-click on the reply's closing paragraph", async ({
    page,
  }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    // Triple-clicking any *earlier* paragraph always worked, because the
    // selection's far boundary landed on the next paragraph — still inside the
    // message. On the closing paragraph that boundary escapes `.message-render`
    // and used to suppress the popup entirely, even though the user selected
    // nothing outside the message.
    await messagesView(page).getByText(CLOSING_PARAGRAPH).scrollIntoViewIfNeeded();
    await expect(async () => {
      await tripleClickText(page, CLOSING_PARAGRAPH);
      const button = quoteButton(page);
      await expect(button).toBeVisible({ timeout: 3000 });
      await button.click({ timeout: POPUP_PRESS_TIMEOUT });
      await replyField(page).press('Enter', { timeout: POPUP_PRESS_TIMEOUT });
      await expect(pendingChips(page)).toHaveCount(1);
    }).toPass({ timeout: 30000 });

    // The excerpt is the closing paragraph itself, not the overhang.
    await expect(pendingChips(page)).toContainText(CLOSING_PARAGRAPH);
  });

  test('stays when a one-paragraph message is triple-clicked', async ({ page }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    // The selection ends inside the *next* message, past the author line every message
    // starts with. That line is text nobody can select, and counting it as selected made
    // the popup come with the second click and go again with the third.
    await scrollSelectionTo(page, PARAGRAPHS_PROMPT, 0.5);
    const point = await measureNeedle(page, PARAGRAPHS_PROMPT);
    await page.mouse.click(point.x, point.y, { clickCount: 3, delay: 40 });
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    await expect(quoteButton(page)).toBeVisible();
    await quoteButton(page).click({ timeout: POPUP_PRESS_TIMEOUT });
    await replyField(page).press('Enter');
    await expect(pendingChips(page)).toHaveCount(1);
    await expect(pendingChips(page)).toContainText(PARAGRAPHS_PROMPT);
  });

  test('stays on a word double-clicked while the answer is still being written', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);
    const response = await sendMessage(page, STREAMING_PROMPT);
    expect(response.ok()).toBeTruthy();
    const stop = page.getByRole('button', { name: 'Stop generating' });
    await expect(messagesView(page).getByText(STREAMING_OPENING).last()).toBeVisible({
      timeout: 20000,
    });
    await doubleClickWord(page, STREAMING_OPENING);
    await expect(quoteButton(page)).toBeVisible();
    await expect(stop, 'the word must be selected before the answer ends').toBeVisible();
    const selected = await page.evaluate(() => window.getSelection()?.toString().trim());
    expect(selected).toBeTruthy();

    // The end of the turn draws the reply's blocks again, which takes the selected text away
    // from under the selection. The reader did nothing, so neither the word nor the popup goes.
    await waitForReplyToSettle(page);
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe(selected);
    await expect(quoteButton(page)).toBeVisible();
    await quoteButton(page).click({ timeout: POPUP_PRESS_TIMEOUT });
    await replyField(page).press('Enter');
    await expect(pendingChips(page)).toContainText(selected ?? '');
  });

  test('comes back with a selection that was scrolled out of view', async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 900, height: 500 });
    await seedParagraphReply(page);
    await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.5);
    await selectMessageText(page, OPENING_PARAGRAPH);
    await expect(quoteButton(page)).toBeVisible();
    await scrollSelectionTo(page, OPENING_PARAGRAPH, -0.4);
    await expect(quoteButton(page)).toBeHidden();
    await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.5);
    await expect(quoteButton(page)).toBeVisible();
  });

  test('leaves the reader where they are when a passage is quoted', async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 900, height: 500 });
    await seedParagraphReply(page);
    await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.5);
    await selectMessageText(page, OPENING_PARAGRAPH);
    await expect(quoteButton(page)).toBeVisible();
    const before = await measureNeedle(page, OPENING_PARAGRAPH);
    await quoteButton(page).click();
    await expect(replyField(page)).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pendingChips(page)).toHaveCount(1);
    await expect(page.getByRole('textbox', { name: 'Message input' })).toBeFocused();
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    const after = await measureNeedle(page, OPENING_PARAGRAPH);
    expect(Math.abs(after.y - before.y)).toBeLessThan(2);
  });

  test('selects a word that lies beside the marks of the message navigation', async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 1000, height: 700 });
    await seedParagraphReply(page);
    await sendMessage(page, PARAGRAPHS_PROMPT);
    await waitForReplyToSettle(page);
    const rail = page.getByRole('navigation', { name: 'Message navigation' });
    await expect(rail).toBeVisible();

    // The rail lies over the end of the lines. Find a width that wraps a word to where the rail
    // is and its marks, which take the last 24 px of it, are not.
    let word: { x: number; y: number; text: string } | null = null;
    for (let width = 1000; width > 780 && !word; width -= 12) {
      await page.setViewportSize({ width, height: 700 });
      await page.waitForTimeout(150);
      word = await wordBesideMarks(page);
    }
    expect(word, 'some width must put a word under the rail').not.toBeNull();
    if (!word) {
      return;
    }
    await page.mouse.dblclick(word.x, word.y);
    await expect(quoteButton(page)).toBeVisible();
    expect(await page.evaluate(() => window.getSelection()?.toString().trim())).toBe(word.text);

    // The marks still answer the pointer.
    await quoteButton(page).click();
    await replyField(page).press('Enter');
    await expect(quoteButton(page)).toBeHidden();
    const top = await messagesView(page).getByText(PARAGRAPHS_PROMPT).first().boundingBox();
    await rail.locator('[data-msg-id]').nth(1).click();
    await expect
      .poll(async () => {
        const box = await messagesView(page).getByText(PARAGRAPHS_PROMPT).first().boundingBox();
        return Math.round(box?.y ?? 0) - Math.round(top?.y ?? 0);
      })
      .not.toBe(0);
  });

  test('is entered and left by keyboard with the text still selected', async ({ page }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);
    await selectMessageText(page, OPENING_PARAGRAPH);
    await expect(quoteButton(page)).toBeVisible();
    const selected = () => page.evaluate(() => window.getSelection()?.toString());

    await page.keyboard.press('Alt+F10');
    await expect(selectionMenu(page).getByRole('button').first()).toBeFocused();
    await page.keyboard.press('End');
    await page.keyboard.press('Home');
    expect(await selected()).toBe(OPENING_PARAGRAPH);
    await page.keyboard.press('Escape');
    await expect(selectionMenu(page)).toBeHidden();
    expect(await selected()).toBe(OPENING_PARAGRAPH);
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    await expect(selectionMenu(page)).toBeHidden();
  });

  test('still refuses a selection that really spans two messages', async ({ page }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    // Clamping the block-boundary overhang must not soften this: here visible
    // text from both the user's message and the reply is selected.
    //
    // Retried as a unit, and re-checked at the end: the reply's blocks
    // re-render when the turn settles (the streaming fade unwraps its per-word
    // spans), which swaps out the nodes the range points at and collapses it.
    // An attempt only counts once the selection the popup judged was still the
    // cross-message one, so a collapse cannot pass this test by default.
    await expect(async () => {
      await selectAcrossMessages(page, PARAGRAPHS_PROMPT, OPENING_PARAGRAPH);

      // Sit out the settle interval before asserting. `toBeHidden` is satisfied
      // by an element that has not been created *yet*, so checking straight away
      // would pass before the timer had a chance to publish anything.
      await page.waitForTimeout(SETTLE_OBSERVATION_MS);
      expect(
        await selectedMessageCount(page),
        'the selection must outlive the settle wait, still crossing two messages',
      ).toBeGreaterThan(1);
      await expect(quoteButton(page)).toBeHidden();
      await expect(pendingChips(page)).toHaveCount(0);
    }).toPass({ timeout: 30000 });
  });

  test('keeps the popup pinned to the selection while the chat scrolls', async ({ page }) => {
    test.setTimeout(120000);
    // A short viewport guarantees the reply overflows and can actually scroll.
    await page.setViewportSize({ width: 900, height: 500 });
    await seedParagraphReply(page);

    let beforeY = 0;
    await expect(async () => {
      await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.75);
      await selectMessageText(page, OPENING_PARAGRAPH);
      await expect(quoteButton(page)).toBeVisible({ timeout: 3000 });
      const before = await quoteButton(page).boundingBox();
      expect(before).not.toBeNull();
      beforeY = before!.y;
    }).toPass({ timeout: 30000 });

    // Scrolling used to dismiss the popup on the first event, which the chat's
    // own auto-scroll fires constantly while streaming. It now follows instead.
    const moved = await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.25);
    expect(Math.abs(moved)).toBeGreaterThan(0);

    await expect(quoteButton(page)).toBeVisible();
    await expect(async () => {
      const after = await quoteButton(page).boundingBox();
      expect(after).not.toBeNull();
      expect(Math.abs(after!.y - beforeY)).toBeGreaterThan(Math.abs(moved) / 2);
    }).toPass({ timeout: 5000 });

    // Still the right excerpt after travelling with the text.
    await quoteButton(page).click();
    await replyField(page).press('Enter');
    await expect(pendingChips(page)).toContainText(OPENING_PARAGRAPH);
  });

  test('hides the popup when a selection inside a table scrolls out of the chat', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 900, height: 500 });
    await seedParagraphReply(page);

    // Table cells live in `.markdown-table-wrapper`, a scroll container nested
    // inside the message. Honouring only the nearest clipper would let the outer
    // list carry the whole table under the header while the wrapper still
    // reported the selection visible, stranding the popup over the composer.
    await expect(async () => {
      await scrollSelectionTo(page, TABLE_CELL, 0.5);
      await selectMessageText(page, TABLE_CELL);
      await expect(quoteButton(page)).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30000 });

    const scrolledAway = await page.evaluate(() => {
      const message = document.querySelector('.message-render');
      const scroller = message?.closest('.scrollbar-gutter-stable');
      if (!scroller) {
        throw new Error('No message scroll container');
      }
      const start = scroller.scrollTop;
      scroller.scrollTop = scroller.scrollHeight;
      return scroller.scrollTop - start;
    });
    expect(Math.abs(scrolledAway)).toBeGreaterThan(0);

    await expect(quoteButton(page)).toBeHidden({ timeout: 5000 });
  });

  test('hides the popup when a table is scrolled sideways past the selection', async ({ page }) => {
    test.setTimeout(120000);
    await page.setViewportSize({ width: 900, height: 500 });
    await seedParagraphReply(page);

    // A wide table scrolls inside the message, so the selected cell can leave
    // view without the message moving at all. Judging visibility from the
    // message's ancestors, or on the vertical axis alone, would miss this
    // entirely and leave the popup pinned beside a cell that is no longer there.
    await expect(async () => {
      await scrollSelectionTo(page, TABLE_CELL, 0.5);
      await selectMessageText(page, TABLE_CELL);
      await expect(quoteButton(page)).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30000 });

    const scrolledSideways = await page.evaluate(() => {
      const wrapper = document.querySelector('.markdown-table-wrapper');
      if (!wrapper) {
        throw new Error('No table wrapper');
      }
      const room = wrapper.scrollWidth - wrapper.clientWidth;
      if (room <= 0) {
        throw new Error(
          `Table does not overflow sideways (scrollWidth ${wrapper.scrollWidth}, clientWidth ${wrapper.clientWidth})`,
        );
      }
      wrapper.scrollLeft = room;
      return wrapper.scrollLeft;
    });
    expect(scrolledSideways).toBeGreaterThan(0);

    await expect(quoteButton(page)).toBeHidden({ timeout: 5000 });
  });

  test('hides the popup when the selection collapses without a mouse event', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const response = await sendMessage(page, 'seed for collapse');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });

    await expect(async () => {
      await doubleClickWord(page, MOCK_REPLY_TEXT);
      await expect(quoteButton(page)).toBeVisible({ timeout: 3000 });
    }).toPass({ timeout: 30000 });

    // Collapse the selection the way a streaming markdown re-render does —
    // dropping the selected text node fires only `selectionchange`, not a
    // mouse/key event. The popup must not linger over the now-empty caret.
    await page.evaluate(() => window.getSelection()?.collapseToEnd());
    await expect(quoteButton(page)).toBeHidden({ timeout: 5000 });
  });

  test('stages each selection as its own chip in the tray, and removes one @scenario:staged-quotes-show-as-chips-and-remove-one', async ({
    page,
  }) => {
    test.setTimeout(120000);
    const firstMessage = 'quote target alpha';

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const response = await sendMessage(page, firstMessage);
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });

    // First the assistant reply, then the user's own message.
    await addQuote(page, MOCK_REPLY_TEXT, 1);
    await addQuote(page, firstMessage, 2);

    // The tray holds one chip per excerpt, each carrying its own text.
    await expect(
      pendingChips(page).filter({ hasText: new RegExp(MOCK_REPLY_TEXT, 'i') }),
    ).toHaveCount(1);
    await expect(pendingChips(page).filter({ hasText: firstMessage })).toHaveCount(1);

    // Remove the reply's chip; the other excerpt stays staged.
    await pendingChips(page)
      .filter({ hasText: new RegExp(MOCK_REPLY_TEXT, 'i') })
      .getByRole('button', { name: /remove quote/i })
      .click();
    await expect(pendingChips(page)).toHaveCount(1);
    await expect(pendingChips(page)).toContainText(firstMessage);
    await expect(pendingChips(page)).not.toContainText(new RegExp(MOCK_REPLY_TEXT, 'i'));

    // Send; only the remaining quote pins to the new user message.
    const followUp = await sendMessage(page, 'expand on this');
    expect(followUp.ok()).toBeTruthy();
    await expect(messageQuotes(page)).toContainText(firstMessage);
    await expect(messageQuotes(page)).not.toContainText(new RegExp(MOCK_REPLY_TEXT, 'i'));
  });

  test('removes a staged quote via keyboard', async ({ page }) => {
    test.setTimeout(120000);
    const firstMessage = 'quote target beta';

    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const response = await sendMessage(page, firstMessage);
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await addQuote(page, MOCK_REPLY_TEXT, 1);
    await addQuote(page, firstMessage, 2);

    // Each chip's remove control is a real focusable button: focus + Enter
    // removes just that excerpt without touching the pointer.
    const removeButton = pendingChips(page)
      .filter({ hasText: new RegExp(MOCK_REPLY_TEXT, 'i') })
      .getByRole('button', { name: /remove quote/i });
    await removeButton.focus();
    await expect(removeButton).toBeFocused();
    await page.keyboard.press('Enter');
    await expect(pendingChips(page)).toHaveCount(1);
    await expect(pendingChips(page)).toContainText(firstMessage);
  });

  test('re-merges a persisted quote into later-turn history (durable)', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    // Turn 1: quote the assistant reply and send a (labeled) message carrying it.
    let response = await sendMessage(page, 'seed for durable');
    expect(response.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await addQuote(page, MOCK_REPLY_TEXT, 1);
    response = await sendMessage(page, 'E2E_REPLY:carryquote');
    expect(response.ok()).toBeTruthy();
    // Wait for turn 1's generation to fully finish before sending again — a new
    // submit is blocked while the prior turn is still streaming.
    await expect(messagesView(page).getByText('E2E reply carryquote')).toBeVisible({
      timeout: 20000,
    });
    await expect(messageQuotes(page)).toContainText(MOCK_REPLY_TEXT);

    // Turn 2: no new quote. The prior quoted turn must be re-merged into history,
    // so the model still receives the blockquote on this later turn.
    response = await sendMessage(page, 'E2E_ASSERT_QUOTE:reply');
    expect(response.ok()).toBeTruthy();
    await expect(messagesView(page).getByText(QUOTE_ASSERTION_PASSED)).toBeVisible({
      timeout: 20000,
    });
  });
});

/**
 * A phone reaches this feature through a completely different event path than a
 * desktop: there is no `mouseup` to hang the popup off, and the tap that would
 * accept it is also the gesture that dismisses the selection. Both halves are
 * covered here on an emulated Pixel 5 with a real touchscreen.
 *
 * Headless Chromium has no Android/iOS long-press-to-select gesture, so each
 * test presses with the touchscreen (which is what marks the selection as
 * touch-driven, and is the only pointer event a long-press delivers) and then
 * places the selection directly. What reaches the component is exactly what a
 * real phone leaves behind: a selection announced by `selectionchange` alone,
 * with no mouse event anywhere in the sequence.
 */
test.describe('quote references on touch devices', () => {
  test.use(PIXEL_5);

  /** Long-press equivalent: touch the text, then select it without any mouse event. */
  async function touchSelect(page: Page, needle: string) {
    await messagesView(page)
      .locator('.message-render')
      .filter({ hasText: needle })
      .last()
      .scrollIntoViewIfNeeded();
    const point = await measureNeedle(page, needle);
    /** Drop any earlier selection *before* the press. Chromium answers a
     *  synthetic tap with compatibility mouse events, and a leftover selection
     *  would let that `mouseup` summon the popup down the desktop path —
     *  passing this spec for a reason no phone ever reproduces. Cleared first,
     *  the press carries only its touch pointer, and the selection that follows
     *  is announced by `selectionchange` alone. */
    await page.evaluate(() => window.getSelection()?.removeAllRanges());
    await page.touchscreen.tap(point.x, point.y);
    await selectMessageText(page, needle, false);
  }

  test('summons the popup from a mouse-less touch selection and adds it by tap', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    await expect(async () => {
      await touchSelect(page, CLOSING_PARAGRAPH);
      await expect(quoteButton(page)).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 30000 });

    // The OS callout (Copy/Share/Look Up) claims the space directly above a
    // touch selection, so the popup takes the space below it.
    const popup = await quoteButton(page).boundingBox();
    const bottom = await selectionBottom(page);
    expect(popup).not.toBeNull();
    expect(bottom).not.toBeNull();
    expect(popup!.y).toBeGreaterThanOrEqual(bottom!);

    // Comfortable tap target, not the compact desktop pill.
    expect(popup!.height).toBeGreaterThanOrEqual(44);

    // Tapping has to commit before the tap dismisses the selection out from
    // under the click, the second reason this was unusable on a phone.
    await quoteButton(page).tap();
    // The caret is in the field for the reply, which is what opens a phone's keyboard, and stays
    // there: the click a browser sends after a tap must not land on what has just opened.
    await expect(replyField(page)).toBeFocused();
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    await expect(replyField(page)).toBeFocused();
    await expect(pendingChips(page)).toHaveCount(0);
    await page.getByRole('button', { name: 'Add to message' }).tap();
    await expect(pendingChips(page)).toHaveCount(1);
    await expect(pendingChips(page)).toContainText(CLOSING_PARAGRAPH);
  });

  test('carries a touch-selected excerpt through to the model', async ({ page }) => {
    test.setTimeout(120000);
    await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
    await selectMockEndpoint(page, MOCK_ENDPOINTS[0]);

    const seeded = await sendMessage(page, 'seed for touch quote');
    expect(seeded.ok()).toBeTruthy();
    await expect(mockReply(page)).toBeVisible({ timeout: 20000 });
    await waitForReplyToSettle(page);

    await expect(async () => {
      await touchSelect(page, MOCK_REPLY_TEXT);
      const button = quoteButton(page);
      await expect(button).toBeVisible({ timeout: 5000 });
      await button.tap({ timeout: POPUP_PRESS_TIMEOUT });
      await page
        .getByRole('button', { name: 'Add to message' })
        .tap({ timeout: POPUP_PRESS_TIMEOUT });
      await expect(pendingChips(page)).toHaveCount(1);
    }).toPass({ timeout: 30000 });

    // End to end from a finger: the mock model confirms the blockquote arrived.
    const response = await sendMessage(page, 'E2E_ASSERT_QUOTE:reply');
    expect(response.ok()).toBeTruthy();
    await expect(messagesView(page).getByText(QUOTE_ASSERTION_PASSED)).toBeVisible({
      timeout: 20000,
    });
    await expect(messageQuotes(page)).toContainText(MOCK_REPLY_TEXT);
  });

  test('adds nothing when a press on the popup is dragged away and released', async ({ page }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    await expect(async () => {
      await touchSelect(page, CLOSING_PARAGRAPH);
      await expect(quoteButton(page)).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 30000 });

    // Committing on the press would make this gesture — starting a scroll on
    // the button, or touching it and thinking better of it — add the quote
    // anyway. A button has to stay cancellable.
    const popup = await quoteButton(page).boundingBox();
    expect(popup).not.toBeNull();
    const centre = { x: popup!.x + popup!.width / 2, y: popup!.y + popup!.height / 2 };
    await page.evaluate(
      ({ x, y }) => {
        const button = document.querySelector(
          '[data-testid="selection-menu"] [data-action="quote"]',
        );
        if (!button) {
          throw new Error('Popup is not mounted');
        }
        const options = { bubbles: true, cancelable: true, pointerId: 1, pointerType: 'touch' };
        button.dispatchEvent(
          new PointerEvent('pointerdown', { ...options, clientX: x, clientY: y }),
        );
        /** Released far from the button, the way a drag-away cancel ends. */
        button.dispatchEvent(
          new PointerEvent('pointerup', { ...options, clientX: x, clientY: y + 400 }),
        );
      },
      { x: centre.x, y: centre.y },
    );

    await expect(pendingChips(page)).toHaveCount(0);
  });

  test('dismisses the popup when a cancelled press took the selection with it', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    await expect(async () => {
      await touchSelect(page, CLOSING_PARAGRAPH);
      await expect(quoteButton(page)).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 30000 });

    const popup = await quoteButton(page).boundingBox();
    expect(popup).not.toBeNull();

    // A press keeps the button alive through a collapsing selection so the
    // release has something to land on. When that press is then cancelled, the
    // collapse it masked still has to be honoured — otherwise the popup lingers
    // over a selection that no longer exists and a later tap adds a dead quote.
    //
    // The three steps are deliberately separate. `selectionchange` is delivered
    // asynchronously, so collapsing and cancelling in one synchronous block lets
    // the event arrive *after* the press has already ended — the ordinary path,
    // which passes with or without the fix. Waiting for delivery in between is
    // what reproduces a real press: long enough for the collapse to land while
    // the press is still masking it.
    const press = { x: popup!.x + popup!.width / 2, y: popup!.y + popup!.height / 2 };
    await page.evaluate(({ x, y }) => {
      const button = document.querySelector('[data-testid="selection-menu"] [data-action="quote"]');
      if (!button) {
        throw new Error('Popup is not mounted');
      }
      button.dispatchEvent(
        new PointerEvent('pointerdown', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
          clientX: x,
          clientY: y,
        }),
      );
    }, press);

    const collapseDelivered = await page.evaluate(
      () =>
        new Promise<boolean>((resolve) => {
          const timer = setTimeout(() => resolve(false), 2000);
          document.addEventListener(
            'selectionchange',
            () => {
              clearTimeout(timer);
              resolve(true);
            },
            { once: true },
          );
          window.getSelection()?.removeAllRanges();
        }),
    );
    expect(collapseDelivered, 'the masked collapse must reach the component').toBe(true);

    await page.evaluate(() => {
      const button = document.querySelector('[data-testid="selection-menu"] [data-action="quote"]');
      if (!button) {
        throw new Error('Popup was dismissed before the press ended');
      }
      button.dispatchEvent(
        new PointerEvent('pointercancel', {
          bubbles: true,
          cancelable: true,
          pointerId: 1,
          pointerType: 'touch',
        }),
      );
    });

    await expect(quoteButton(page)).toBeHidden({ timeout: 5000 });
    await expect(pendingChips(page)).toHaveCount(0);
  });

  test('never shows a popup for a selection scrolled away during the settle wait', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    // A mouse-less selection is only published once it has been quiet for the
    // settle interval, and nothing is tracked until then — so a scroll inside
    // that window is invisible to the re-anchoring path. Publishing without
    // re-checking would clamp an off-screen reading into view and strand the
    // popup over the composer.
    await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.5);
    await selectMessageText(page, OPENING_PARAGRAPH, false);
    // Just past the top edge, not all the way to the end of the conversation:
    // a violent scroll re-renders the messages and drops the selection outright,
    // which would hide the popup for a reason that has nothing to do with this.
    const scrolledAway = await scrollSelectionTo(page, OPENING_PARAGRAPH, -0.4);
    expect(Math.abs(scrolledAway)).toBeGreaterThan(0);

    // The selection has to survive, or this proves nothing.
    const stillSelected = await page.evaluate(() => {
      const selection = window.getSelection();
      return !!selection && selection.rangeCount > 0 && !selection.isCollapsed;
    });
    expect(stillSelected, 'the selection must outlive the scroll').toBe(true);

    // Sit out the settle interval before asserting. `toBeHidden` is satisfied by
    // an element that has not been created *yet*, so checking straight away
    // would pass before the timer had a chance to publish anything.
    await page.waitForTimeout(SETTLE_OBSERVATION_MS);
    await expect(quoteButton(page)).toBeHidden();
    await expect(pendingChips(page)).toHaveCount(0);
  });

  test('survives the scroll a phone fires while selecting', async ({ page }) => {
    test.setTimeout(120000);
    await seedParagraphReply(page);

    await expect(async () => {
      await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.75);
      await touchSelect(page, OPENING_PARAGRAPH);
      await expect(quoteButton(page)).toBeVisible({ timeout: 5000 });
    }).toPass({ timeout: 30000 });

    // Nudging the list (the URL bar collapsing does the same via `resize`) used
    // to throw the selection away before the user could reach the button.
    const moved = await scrollSelectionTo(page, OPENING_PARAGRAPH, 0.25);
    expect(Math.abs(moved)).toBeGreaterThan(0);

    await expect(quoteButton(page)).toBeVisible();
    await quoteButton(page).tap();
    await replyField(page).press('Enter');
    await expect(pendingChips(page)).toContainText(OPENING_PARAGRAPH);
  });
});
