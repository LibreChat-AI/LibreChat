import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import AxeBuilder from '@axe-core/playwright';
import { expect, test } from '@playwright/test';
import type { Page } from '@playwright/test';
import type { AgentDetail } from './agents.helpers';
import {
  MOCK_ENDPOINTS,
  getAccessToken,
  messagesView,
  requestJson,
  sendMessage,
  sendMessageAndWaitForCompletion,
} from './helpers';
import { cleanupAgent, selectAgent, uniqueAgentName } from './agents.helpers';
import { settle } from './scenarios/style.helpers';
import { getSecondaryE2EUser } from '../../setup/users.mock';
import { login } from '../../setup/authenticate';
import cleanupUser from '../../setup/cleanupUser';

const TITLE = 'Garden report';
const heading = (text: string) =>
  `<!doctype html><link rel="stylesheet" href="style.css"><h1>${text}</h1>`;

/** `repair` is what the model changes when it hears that the artifact displays with errors. */
const callPrompt = (name: string, args: object, repair?: object) =>
  `E2E_ARTIFACT_CALL:${JSON.stringify({ name, args, repair })}`;

const panel = (page: Page, title = TITLE) => page.getByRole('region', { name: title });
/**
 * The page a model wrote, in the frame without an origin inside of the frame that isolates it.
 * Until it is there, the panel also has the frames of its preview, which have no address.
 */
const content = (page: Page, title = TITLE) =>
  page.frameLocator(`section:has(h2:text-is("${title}")) iframe[src]`).frameLocator('iframe');
const row = (page: Page, version: number, title = TITLE) =>
  messagesView(page).getByRole('button', { name: new RegExp(`${title}.*Version ${version}`) });

interface Listed {
  _id: string;
  artifactId: string;
  title: string;
}

async function published(page: Page, token: string, title = TITLE): Promise<Listed> {
  const { data } = await requestJson<{ data: Listed[] }>(page, {
    path: '/api/artifacts',
    token,
  });
  const found = data.find((one) => one.title === title);
  if (!found) throw new Error('The artifact was not saved');
  return found;
}

/** A chat with an agent that has the artifact tools. */
async function withAuthor(page: Page, run: (token: string) => Promise<void>): Promise<void> {
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const agent = await requestJson<AgentDetail>(page, {
    path: '/api/agents',
    token,
    method: 'POST',
    body: {
      name: uniqueAgentName('Artifact author'),
      tools: ['artifact_tools'],
      provider: MOCK_ENDPOINTS[0].label,
      model: MOCK_ENDPOINTS[0].model,
    },
  });
  try {
    await selectAgent(page, agent.name ?? '');
    await run(token);
  } finally {
    await cleanupAgent(page, agent.id);
  }
}

test('an artifact opens beside the chat, follows its updates and is there after a reload', async ({
  page,
}) => {
  test.setTimeout(150_000);
  await withAuthor(page, async (token) => {
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', {
        title: TITLE,
        kind: 'html',
        files: [
          { path: 'index.html', content: heading('First half') },
          { path: 'style.css', content: 'h1 { color: rgb(1, 2, 3) }' },
        ],
      }),
    );
    /** It opens by itself, from its own files, and leaves the focus where it was. */
    await expect(content(page).locator('h1')).toHaveText('First half');
    await expect(content(page).locator('h1')).toHaveCSS('color', 'rgb(1, 2, 3)');
    await expect(panel(page).getByRole('heading', { name: TITLE })).not.toBeFocused();
    await expect(row(page, 1)).toHaveAttribute('aria-expanded', 'true');
    /** Both frames are ours, so a screen reader finds a name on each. */
    const outer = panel(page).locator('iframe[src]');
    await expect(outer).toHaveAttribute('title', TITLE);
    await expect(outer.contentFrame().locator('iframe')).toHaveAttribute('title', TITLE);
    /** What is inside of the frame is the model's, and the frame hides it from this check. */
    const scan = await new AxeBuilder({ page })
      .include('section:has(iframe[src*="/exhibit/"])')
      .exclude('iframe')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(scan.violations).toEqual([]);

    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('update_artifact', {
        artifact_id: (await published(page, token)).artifactId,
        base_version: 1,
        edits: [{ path: 'index.html', old_text: 'First half', new_text: 'Full year' }],
      }),
    );
    await expect(content(page).locator('h1')).toHaveText('Full year');
    await expect(panel(page).getByRole('button', { name: 'Version 2' })).toBeVisible();

    /** A saved chat shows the rows alone, and asks for an artifact when one is opened. */
    const asked: string[] = [];
    page.on('request', (request) => {
      if (/\/api\/artifacts\/.+\/view$/.test(request.url())) asked.push(request.url());
    });
    await page.reload();
    await expect(row(page, 2)).toBeVisible();
    await expect(panel(page)).toHaveCount(0);
    expect(asked).toEqual([]);
    await row(page, 1).click();
    await expect(content(page).locator('h1')).toHaveText('First half');
    await expect(panel(page).getByRole('heading', { name: TITLE })).toBeFocused();
    expect(asked).toHaveLength(1);
    await page.keyboard.press('Escape');
    await expect(panel(page)).toHaveCount(0);
    await expect(row(page, 1)).toBeFocused();
  });
});

test('a call that is still being written keeps its title and text after a reload', async ({
  page,
}) => {
  test.setTimeout(120_000);
  const id = randomUUID();
  const title = 'Half-written report';
  const gate = join(__dirname, '../../.generated', `artifact-call-${id}.release`);
  const text = '<h1>First half</h1><p title="second">Second half</p>';
  /** Ends between the backslash and the quote it escapes. */
  const after = '<h1>First half</h1><p title=\\';
  const args = { title, kind: 'html', files: [{ path: 'index.html', content: text }] };
  const prompt = { name: 'create_artifact', args, hold: { id, after } };
  const call = messagesView(page).getByRole('button', { name: new RegExp(title) });
  /** The preview keeps a second, empty frame to load the next version of the text into. */
  const draft = page
    .locator(`section:has(h2:text-is("${title}")) iframe:not([src]):not([srcdoc=""])`)
    .first()
    .contentFrame();

  try {
    await withAuthor(page, async (token) => {
      await sendMessage(page, `E2E_ARTIFACT_CALL:${JSON.stringify(prompt)}`);
      await expect(call).toBeVisible();
      await expect(draft.locator('h1').first()).toHaveText('First half');
      await expect(page).toHaveURL(/\/c\/(?!new)/);

      await page.reload();
      await expect(call).toBeVisible();
      await expect(draft.locator('h1').first()).toHaveText('First half');

      await writeFile(gate, '');
      await expect(messagesView(page).getByText('E2E create_artifact done')).toBeVisible();
      await expect(content(page, title).locator('p')).toHaveText('Second half');
      await expect(content(page, title).locator('p')).toHaveAttribute('title', 'second');
      await published(page, token, title);
    });
  } finally {
    await rm(gate, { force: true });
  }
});

for (const { name, files, repair, problem } of [
  {
    name: 'a script that fails',
    files: {
      'index.html': '<h1>Stock</h1><script src="app.js"></script>',
      'app.js': 'drawRows();',
    },
    repair: { edits: [{ path: 'app.js', old_text: 'drawRows', new_text: 'String' }] },
    problem: 'Uncaught ReferenceError: drawRows is not defined',
  },
  {
    name: 'a file that is missing',
    files: {
      'index.html': '<h1>Stock</h1><script src="app.js"></script>',
      'app.js': "fetch('stock.json').catch(() => {});",
    },
    repair: { files: [{ path: 'stock.json', content: '{}' }] },
    problem: 'stock.json not_in_artifact',
  },
]) {
  test(`an agent hears of ${name} and repairs it`, async ({ page }) => {
    test.setTimeout(120_000);
    await withAuthor(page, async () => {
      const create = {
        kind: 'html',
        title: `Stock with ${name}`,
        files: Object.entries(files).map(([path, text]) => ({ path, content: text })),
      };
      await sendMessageAndWaitForCompletion(page, callPrompt('create_artifact', create, repair));
      const chat = messagesView(page);
      await expect(chat.getByText(`E2E artifact repaired: ${problem}, then ok`)).toBeVisible();
      await expect(row(page, 2, create.title)).not.toContainText('problem');
      await expect(
        panel(page, create.title).getByRole('button', { name: 'Version 2' }),
      ).toBeVisible();
    });
  });
}

test('an agent is told when nobody sees what it saved, and the person can ask for a repair later', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const title = 'Unseen report';
  await withAuthor(page, async (token) => {
    const files = [{ path: 'index.html', content: heading('Fine') }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    await panel(page, title).getByRole('button', { name: 'Close' }).click();
    await expect(panel(page, title)).toHaveCount(0);
    /** The panel opens once per run, so it stays closed for a change in a later one only if asked. */
    await page.evaluate(() =>
      Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }),
    );
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt(
        'update_artifact',
        {
          base_version: 1,
          artifact_id: (await published(page, token, title)).artifactId,
          files: [{ path: 'index.html', content: '<h1>Broken</h1><script>missing()</script>' }],
        },
        { files },
      ),
    );
    /** Declined by the browser, not given up after the wait. */
    await expect(
      messagesView(page).getByText('E2E artifact displayed: pending not_open', { exact: true }),
    ).toBeVisible();
    await page.evaluate(() => Reflect.deleteProperty(document, 'visibilityState'));

    if ((await panel(page, title).count()) === 0) await row(page, 2, title).click();
    await panel(page, title).getByRole('button', { name: 'Fix with agent' }).click();
    const composer = page.getByRole('textbox', { name: 'Message input' });
    await expect(composer).toHaveValue(
      `The artifact "${title}" has problems in version 2. Check how it displayed for me and fix them.`,
    );
    await expect(composer).toBeFocused();
  });
});

test('a change that is based on an older version is refused, and nothing is lost', async ({
  page,
}) => {
  test.setTimeout(150_000);
  const title = 'Shared plan';
  await withAuthor(page, async (token) => {
    const files = [{ path: 'index.html', content: heading('First') }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    await expect(content(page, title).locator('h1')).toHaveText('First');
    const { artifactId } = await published(page, token, title);
    /** Another tab of the same person was faster. */
    await requestJson(page, {
      token,
      method: 'POST',
      path: `/api/artifacts/${artifactId}/versions`,
      body: {
        baseVersion: 1,
        files: [{ path: 'index.html', content: heading('From another tab') }],
      },
    });
    const change = (base_version: number, text: string) =>
      callPrompt('update_artifact', {
        base_version,
        artifact_id: artifactId,
        files: [{ path: 'index.html', content: heading(text) }],
      });
    await sendMessageAndWaitForCompletion(page, change(1, 'Too late'));
    await expect(
      messagesView(page).getByText('E2E update_artifact refused: version_conflict, live 2'),
    ).toBeVisible();
    const { artifact } = await requestJson<{ artifact: { currentVersion: number } }>(page, {
      token,
      path: `/api/artifacts/${artifactId}`,
    });
    expect(artifact.currentVersion).toBe(2);
    await sendMessageAndWaitForCompletion(page, change(2, 'Informed'));
    /** The panel follows the agent, past the version that came from the other tab. */
    const shown = content(page, title).locator('h1');
    await expect(shown).toHaveText('Informed');

    /** Whoever has chosen an older version stays there, and is told that there is a newer one. */
    await panel(page, title).getByRole('button', { name: 'Version 3' }).click();
    await page.getByRole('menuitemradio', { name: /^Version 1/ }).click();
    await expect(shown).toHaveText('First');
    await sendMessageAndWaitForCompletion(page, change(3, 'Latest'));
    await expect(row(page, 4, title)).toBeVisible();
    await expect(shown).toHaveText('First');
    await panel(page, title).getByRole('button', { name: 'Show the newest version' }).click();
    await expect(shown).toHaveText('Latest');
  });
});

for (const { kind, path, text, element } of [
  { kind: 'html', path: 'index.html', text: '<h1>Seed</h1>', element: 'h1' },
  {
    kind: 'document',
    path: 'plan.md',
    text: '# Seed ![x](https://pictures.example/x.png)',
    element: 'h1',
  },
  { kind: 'diagram', path: 'flow.mmd', text: 'graph TD; Seed-->Plant;', element: 'svg >> nth=0' },
]) {
  test(`an agent creates, reads and changes a ${kind}, and nothing is loaded from elsewhere`, async ({
    page,
  }) => {
    test.setTimeout(150_000);
    const outside: string[] = [];
    page.on('request', (request) => {
      const { hostname, protocol } = new URL(request.url());
      const isLocal = /(^|\.)localhost$|^127\.0\.0\.1$/.test(hostname);
      if (/^(http|ws)s?:$/.test(protocol) && !isLocal) outside.push(request.url());
    });
    const title = `Garden ${kind}`;
    const drawn = content(page, title).locator(element);
    await withAuthor(page, async (token) => {
      const files = [{ path, content: text }];
      await sendMessageAndWaitForCompletion(
        page,
        callPrompt('create_artifact', { title, kind, files }),
      );
      await expect(drawn).toContainText('Seed');

      const { artifactId: artifact_id } = await published(page, token, title);
      await panel(page, title).getByRole('button', { name: 'Close artifact' }).click();
      await sendMessageAndWaitForCompletion(page, callPrompt('read_artifact', { artifact_id }));
      const answer = messagesView(page).getByText('E2E read_artifact done');
      await expect(answer).toContainText('Seed');
      /** Reading opens nothing by itself, and leaves the person a row to open it from. */
      await expect(row(page, 1, title)).toHaveCount(2);
      await expect(panel(page, title)).toHaveCount(0);
      await row(page, 1, title).last().click();
      await expect(drawn).toContainText('Seed');

      const edits = [{ path, old_text: 'Seed', new_text: 'Bulb' }];
      await sendMessageAndWaitForCompletion(
        page,
        callPrompt('update_artifact', { artifact_id, base_version: 1, edits }),
      );
      await expect(drawn).toContainText('Bulb');
    });
    expect(outside).toEqual([]);
  });
}

test('a shared chat names an artifact and gives away nothing of it', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const title = 'Unshared report';
  const secret = 'Only for the author';
  await withAuthor(page, async (token) => {
    const files = [{ path: 'index.html', content: heading(secret) }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    const { artifactId } = await published(page, token, title);
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('update_artifact', {
        artifact_id: artifactId,
        base_version: 1,
        edits: [{ path: 'index.html', old_text: '<h1>', new_text: '<h1 class="title">' }],
      }),
    );
    const conversationId = new URL(page.url()).pathname.split('/').pop();
    const own = await requestJson(page, { path: `/api/messages/${conversationId}`, token });
    expect(JSON.stringify(own)).toContain('</h1>');

    const { shareId } = await requestJson<{ shareId: string }>(page, {
      path: `/api/share/${conversationId}`,
      token,
      method: 'POST',
      body: {},
    });
    /** The prompt of this test holds the files, as the words of a person would. They stay. */
    const answers = (body: { messages: { isCreatedByUser: boolean }[] }) =>
      JSON.stringify(body.messages.filter(({ isCreatedByUser }) => !isCreatedByUser));
    const copy = await requestJson<Parameters<typeof answers>[0]>(page, {
      path: `/api/share/${shareId}/fork`,
      token,
      method: 'POST',
      body: {},
    });
    expect(answers(copy)).toContain(title);
    expect(answers(copy)).not.toContain(secret);
    expect(answers(copy)).not.toContain(artifactId);

    const visitor = await browser.newContext({ storageState: undefined });
    try {
      const visit = await visitor.newPage();
      const loaded = visit.waitForResponse((one) => one.url().endsWith(`/api/share/${shareId}`));
      await visit.goto(new URL(`/share/${shareId}`, page.url()).href);
      const seen = answers(await (await loaded).json());
      expect(seen).toContain(title);
      expect(seen).not.toContain(secret);
      expect(seen).not.toContain(artifactId);
      await expect(visit.getByText('Not shared with this chat.')).toHaveCount(2);
      const { violations } = await new AxeBuilder({ page: visit }).include('main').analyze();
      expect(violations.map(({ id }) => id)).toEqual([]);
      await expect(visit.getByText(/^Version [12]$/)).toHaveCount(2);
      /** The name of a call is drawn as a button, too, and a call without details is disabled. */
      const opens = visit.getByRole('button', { name: new RegExp(title), disabled: false });
      await expect(opens).toHaveCount(0);
    } finally {
      await visitor.close();
    }
  });
});

test('a shared chat opens the artifacts that were shared with it, for as long as they are', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const title = 'Shared report';
  await withAuthor(page, async (token) => {
    const files = [{ path: 'index.html', content: heading('For everyone') }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    const { artifactId } = await published(page, token, title);
    const conversationId = new URL(page.url()).pathname.split('/').pop();

    await page.getByRole('button', { name: 'Chat options' }).click();
    await page.getByTestId('share-conversation-menu-item').click();
    const dialog = page.getByRole('dialog', { name: 'Share chat' });
    const choice = dialog.getByRole('switch', { name: 'Include artifacts (1)' });
    await expect(choice).not.toBeChecked();
    await choice.click();
    const [created] = await Promise.all([
      page.waitForResponse(
        (one) =>
          one.request().method() === 'POST' && one.url().endsWith(`/api/share/${conversationId}`),
      ),
      dialog.getByRole('button', { name: 'Create a shared link' }).click(),
    ]);
    const { shareId }: { shareId: string } = await created.json();

    /** Whoever continues the chat gets a copy of it, and no artifact. */
    const copy = await requestJson<{ messages: { isCreatedByUser: boolean }[] }>(page, {
      path: `/api/share/${shareId}/fork`,
      token,
      method: 'POST',
      body: {},
    });
    const answers = copy.messages.filter(({ isCreatedByUser }) => !isCreatedByUser);
    expect(JSON.stringify(answers)).not.toContain(artifactId);

    const visitor = await browser.newContext({ storageState: undefined });
    try {
      const visit = await visitor.newPage();
      await visit.goto(new URL(`/share/${shareId}`, page.url()).href);
      const opens = visit.getByRole('button', { name: new RegExp(`${title}.*Version 1`) });
      await opens.click();
      const shown = visit.getByRole('dialog', { name: title });
      const inside = shown.frameLocator('iframe[src]').frameLocator('iframe');
      await expect(inside.locator('h1')).toHaveText('For everyone');
      const { violations } = await new AxeBuilder({ page: visit })
        .include('[role="dialog"]')
        .exclude('iframe')
        .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
        .analyze();
      expect(violations.map(({ id }) => id)).toEqual([]);
      await shown.getByRole('button', { name: 'Close' }).click();
      await expect(shown).toHaveCount(0);
      await expect(opens).toBeFocused();

      /** An update that does not ask for them takes them back, also from a page that is open. */
      await requestJson(page, {
        path: `/api/share/${shareId}`,
        token,
        method: 'PATCH',
        body: {},
      });
      await opens.click();
      await expect(shown.getByText('No longer available')).toBeVisible();
      await visit.reload();
      await expect(visit.getByText('Not shared with this chat.')).toBeVisible();
      await expect(opens).toHaveCount(0);
    } finally {
      await visitor.close();
    }
  });
});

test('a visitor opens a public link without an account, until it is withdrawn', async ({
  page,
  browser,
}) => {
  test.setTimeout(120_000);
  const title = 'Public report';
  await withAuthor(page, async () => {
    const files = [{ path: 'index.html', content: heading('In public') }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    await panel(page, title)
      .getByRole('button', { name: /^Share/ })
      .click();
    const section = page.getByRole('region', { name: 'Anyone with the link' });
    await section.getByRole('button', { name: 'Make public link' }).click();
    const address = await section.getByRole('textbox', { name: 'Public address' }).inputValue();

    const visitor = await browser.newContext({ storageState: undefined });
    try {
      const visit = await visitor.newPage();
      await visit.goto(address);
      await expect(visit.getByRole('heading', { name: title })).toBeVisible();
      const inside = visit.frameLocator('iframe[src]').frameLocator('iframe');
      await expect(inside.locator('h1')).toHaveText('In public');

      await section.getByRole('button', { name: 'Withdraw link' }).click();
      await section
        .getByRole('group', { name: 'Withdraw link' })
        .getByRole('button', { name: 'Withdraw', exact: true })
        .click();
      await expect(section.getByRole('button', { name: 'Make public link' })).toBeVisible();
      /** A server remembers what a link answered for up to 30 seconds, so that is the promise. */
      await expect(async () => {
        await visit.reload();
        await expect(visit.getByText('This link does not work any more.')).toBeVisible({
          timeout: 3_000,
        });
      }).toPass({ timeout: 40_000 });
    } finally {
      await visitor.close();
    }
  });
});

test('a person changes a file of an artifact, and that is its next version', async ({ page }) => {
  test.setTimeout(120_000);
  const title = 'Edited report';
  await withAuthor(page, async () => {
    const files = [{ path: 'index.html', content: heading('By the agent') }];
    await sendMessageAndWaitForCompletion(
      page,
      callPrompt('create_artifact', { title, kind: 'html', files }),
    );
    const shown = panel(page, title);
    await shown.getByRole('button', { name: 'Show code' }).click();
    await shown.getByRole('button', { name: 'Edit index.html' }).press('Enter');
    const field = shown.getByRole('textbox', { name: 'Text of index.html' });
    await expect(field).toBeFocused();
    /** A long text keeps its line numbers beside it: only the box around both scrolls. */
    await field.fill('<p>Line</p>\n'.repeat(200));
    const hidden = () => field.evaluate((text) => text.scrollHeight - text.clientHeight);
    await expect.poll(hidden).toBe(0);
    await field.fill(heading('By a person'));
    await expect(shown.getByText('1 file changed')).toBeVisible();
    await shown.getByRole('button', { name: 'Save', exact: true }).press('Enter');
    await expect(shown.getByRole('button', { name: 'Version 2' })).toBeVisible();
    await expect(shown.getByRole('button', { name: 'Edit index.html' })).toBeFocused();
    await expect(content(page, title).locator('h1')).toHaveText('By a person');
  });
});

test('a React artifact is built from its sources, and only they are shown as its code', async ({
  page,
  browser,
}) => {
  test.setTimeout(150_000);
  const title = 'Stock board';
  const app = (text: string) => `export default function App() {\n  return <h1>${text}</h1>;\n}\n`;
  const heading = content(page, title).locator('h1');
  await withAuthor(page, async () => {
    const write = (source: string) =>
      callPrompt('create_artifact', {
        title,
        kind: 'react',
        files: [{ path: 'App.tsx', content: source }],
      });
    /** The agent hears that nothing was saved, and the person sees it. */
    const faulty = `import axios from 'axios';\n${app('Stock')}`;
    await sendMessageAndWaitForCompletion(page, write(faulty));
    const chat = messagesView(page);
    await expect(chat.getByText('E2E create_artifact refused: build_failed')).toBeVisible();
    await expect(chat.getByText('not saved, it does not build')).toBeVisible();

    await sendMessageAndWaitForCompletion(page, write(app('Stock')));
    await expect(heading).toHaveText('Stock');
    await expect(heading).toHaveCSS('color', 'rgb(1, 2, 3)');

    /** A person's change goes through the same build, which leads them to the line it refuses. */
    const shown = panel(page, title);
    await shown.getByRole('button', { name: 'Show code' }).click();
    await shown.getByRole('button', { name: 'Edit App.tsx' }).click();
    const field = shown.getByRole('textbox', { name: 'Text of App.tsx' });
    await field.fill(faulty);
    await shown.getByRole('button', { name: 'Save', exact: true }).click();
    const place = shown.getByRole('alert').getByRole('button', { name: 'App.tsx, line 1' });
    await place.click();
    await expect(field).toBeFocused();
    await expect(field).toHaveValue(faulty);
    await field.fill(app('Full stock'));
    await shown.getByRole('button', { name: 'Save', exact: true }).click();
    await expect(shown.getByRole('button', { name: 'Version 2' })).toBeVisible();
    await expect(heading).toHaveText('Full stock');

    /** Someone with the public link gets the page and cannot load its source code. */
    await shown.getByRole('button', { name: /^Share/ }).click();
    const section = page.getByRole('region', { name: 'Anyone with the link' });
    await expect(section.getByText('not its source code')).toBeVisible();
    await section.getByRole('button', { name: 'Make public link' }).click();
    const address = await section.getByRole('textbox', { name: 'Public address' }).inputValue();
    const visitor = await browser.newContext({ storageState: undefined });
    try {
      const visit = await visitor.newPage();
      const loaded: string[] = [];
      visit.on('response', (response) => {
        if (/\/index\.js$/.test(response.url())) loaded.push(response.url());
      });
      await visit.goto(address);
      const inside = visit.frameLocator('iframe[src]').frameLocator('iframe');
      await expect(inside.locator('h1')).toHaveText('Full stock');
      expect(loaded).toHaveLength(1);
      /** Only a browser resolves every name below `localhost`, so the name is sent along. */
      const statusOf = async (file: string) => {
        const url = new URL(loaded[0].replace(/index\.js$/, file));
        const { host } = url;
        url.hostname = 'localhost';
        return (await visitor.request.get(url.href, { headers: { host } })).status();
      };
      expect(await statusOf('index.js')).toBe(200);
      expect(await statusOf('App.tsx')).toBe(404);
    } finally {
      await visitor.close();
    }
  });
});

test('a contributor submits a shipment that the owner sees across sessions', async ({
  page,
  browser,
  baseURL,
  browserName,
}) => {
  test.skip(
    browserName !== 'chromium' || parseInt(browser.version(), 10) < 152,
    'This browser cannot display shared records.',
  );
  test.setTimeout(120_000);
  const title = 'Shipment board';
  const writer = getSecondaryE2EUser();
  await cleanupUser(writer);
  const { name, email, password } = writer;
  const context = await browser.newContext({
    baseURL,
    locale: 'en-US',
    storageState: { cookies: [], origins: [] },
  });
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const { artifact } = await requestJson<{ artifact: Listed }>(page, {
    path: '/api/artifacts',
    method: 'POST',
    token,
    body: {
      title,
      kind: 'html',
      records: true,
      files: [
        {
          path: 'index.html',
          content:
            '<!doctype html><form><label>Shipment<input></label><button disabled>Add</button></form><output>Waiting</output><script src="app.js"></script>',
        },
        {
          path: 'app.js',
          content: `const input = document.querySelector('input');
            librechat.watch('records', {}, reply => {
              document.querySelector('button').disabled = !reply.ok || !reply.data.canAdd;
              document.querySelector('output').textContent = reply.ok
                ? reply.data.rows.map(row => row.values.shipment).join(', ') || 'Empty'
                : 'Unavailable';
            });
            document.querySelector('form').addEventListener('submit', async event => {
              event.preventDefault();
              const saved = await librechat.call('add_record', { shipment: input.value });
              if (saved.ok) input.value = '';
            });`,
        },
      ],
    },
  });
  const address = `/a/${artifact.artifactId}`;
  const inside = (tab: Page) =>
    tab.getByRole('main', { name: title }).frameLocator('iframe[src]').frameLocator('iframe');
  const show = (tab: Page) => tab.getByRole('button', { name: 'Show records' }).click();
  try {
    const registration = await context.request.post('/api/auth/register', {
      data: { name, email, password, confirm_password: password },
    });
    expect(registration.ok()).toBe(true);
    const other = await context.newPage();
    await other.goto(address);
    await login(other, writer);
    await expect(
      other.getByRole('heading', { name: 'This artifact is not available' }),
    ).toBeVisible();

    await page.goto(address);
    await show(page);
    await expect(inside(page).locator('output')).toHaveText('Empty');
    await page.getByRole('button', { name: `Share ${title}` }).click();
    const dialog = page.getByRole('dialog', { name: `Share ${title}` });
    await dialog.getByRole('combobox', { name: 'Search people or groups' }).fill(email);
    await page.getByRole('option').filter({ hasText: name }).click();
    await dialog
      .getByRole('button', { name: /Can view the artifact but cannot change it/ })
      .click();
    await dialog.getByRole('menuitem', { name: /Contributor/ }).click();
    const saved = page.waitForResponse(
      (response) =>
        response.request().method() === 'PUT' &&
        response.url().endsWith(`/api/permissions/artifact/${artifact._id}`),
    );
    await dialog.getByRole('button', { name: 'Save', exact: true }).click();
    expect((await saved).ok()).toBe(true);
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();

    await other.reload();
    await show(other);
    const form = inside(other);
    await expect(form.locator('output')).toHaveText('Empty');
    await form.getByLabel('Shipment').fill('Box 37');
    await form.getByRole('button', { name: 'Add' }).click();
    await other.getByRole('button', { name: 'Review change' }).click();
    const review = other.getByRole('dialog', { name: 'Add a shared record?' });
    await expect(review).toContainText('Box 37');
    await expect(inside(page).locator('output')).toHaveText('Empty');
    await review.getByRole('button', { name: 'Save' }).click();
    await expect(form.getByLabel('Shipment')).toHaveValue('');
    await expect(inside(page).locator('output')).toHaveText('Box 37');
    await page.reload();
    await expect(inside(page).locator('output')).toHaveText('Waiting');
    await show(page);
    await expect(inside(page).locator('output')).toHaveText('Box 37');
  } finally {
    await context.close();
    await requestJson(page, {
      path: `/api/artifacts/${artifact.artifactId}`,
      token,
      method: 'DELETE',
    }).catch(() => undefined);
    await cleanupUser(writer);
  }
});

test('another person has an artifact only for as long as it is shared', async ({
  page,
  baseURL,
  playwright,
}) => {
  test.setTimeout(120_000);
  const title = 'Private report';
  const reader = getSecondaryE2EUser();
  await cleanupUser(reader);
  const api = await playwright.request.newContext({ baseURL, storageState: undefined });
  try {
    const { name, email, password } = reader;
    const registered = await api.post('/api/auth/register', {
      data: { name, email, password, confirm_password: password },
    });
    expect(registered.ok()).toBe(true);
    const session = await api.post('/api/auth/login', { data: { email, password } });
    const { token: pass, user } = await session.json();
    const options = { headers: { Authorization: `Bearer ${pass}` } };

    await withAuthor(page, async (token) => {
      const files = [{ path: 'index.html', content: heading('Mine') }];
      await sendMessageAndWaitForCompletion(
        page,
        callPrompt('create_artifact', { title, kind: 'html', files }),
      );
      const { _id, artifactId } = await published(page, token, title);
      const path = `/api/artifacts/${artifactId}`;
      const report = {
        status: 'ok',
        renderId: 'x',
        errors: [],
        failedRequests: [],
        violations: [],
      };
      const answers = async () =>
        Promise.all([
          api.get(path, options),
          api.get(`${path}/versions/1/view`, options),
          api.get(`${path}/versions/1/files/index.html`, options),
          api.post(`${path}/versions/1/report`, { ...options, data: report }),
          api.post(`${path}/versions`, { ...options, data: { baseVersion: 1, files } }),
        ]);
      const codes = async () => (await answers()).map((answer) => answer.status());
      const share = (changes: object) =>
        requestJson(page, {
          token,
          method: 'PUT',
          path: `/api/permissions/artifact/${_id}`,
          body: { updated: [], removed: [], ...changes },
        });
      const principal = { type: 'user', id: user.id, name, email, source: 'local' };

      expect(await codes()).toEqual([404, 404, 404, 404, 404]);

      await share({ updated: [{ ...principal, accessRoleId: 'artifact_viewer' }] });
      expect(await codes()).toEqual([200, 200, 200, 204, 403]);
      const { url } = await (await api.get(`${path}/versions/1/view`, options)).json();
      /** Only browsers find every name under `localhost`, so the name goes into the header. */
      const { host, port, pathname } = new URL(url);
      const address = `http://localhost:${port}${pathname}`;
      const view = async () => (await api.get(address, { headers: { Host: host } })).status();
      expect(await view()).toBe(200);

      await share({ removed: [{ ...principal, accessRoleId: 'artifact_viewer' }] });
      expect(await codes()).toEqual([404, 404, 404, 404, 404]);
      /** What a server has just looked up, it uses for another 30 seconds. */
      await expect.poll(view, { timeout: 45_000 }).toBe(404);
    });
  } finally {
    await api.dispose();
    await cleanupUser(reader);
  }
});

test('the address of an artifact leads through the sign-in to the version it names', async ({
  page,
  browser,
  baseURL,
}) => {
  test.setTimeout(120_000);
  const title = 'Linked report';
  const reader = getSecondaryE2EUser();
  const { name, email, password } = reader;
  await cleanupUser(reader);
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const send = <T>(path: string, body: object, method = 'POST') =>
    requestJson<T>(page, { path, token, method, body });
  const { artifact } = await send<{ artifact: Listed }>('/api/artifacts', {
    title,
    kind: 'html',
    files: [{ path: 'index.html', content: heading('First half') }],
  });
  const path = `/api/artifacts/${artifact.artifactId}`;
  await send(`${path}/versions`, {
    baseVersion: 1,
    files: [{ path: 'index.html', content: heading('Full year') }],
  });

  const context = await browser.newContext({
    baseURL,
    locale: 'en-US',
    storageState: { cookies: [], origins: [] },
  });
  try {
    const registered = await context.request.post('/api/auth/register', {
      data: { name, email, password, confirm_password: password },
    });
    expect(registered.ok()).toBe(true);
    const visitor = await context.newPage();
    const main = visitor.getByRole('main', { name: title });
    const shown = main.frameLocator('iframe[src]').frameLocator('iframe').locator('h1');
    const address = `/a/${artifact.artifactId}?v=1`;

    await visitor.goto(address);
    await expect(visitor).toHaveURL(/\/login/);
    await login(visitor, reader);
    await expect(visitor).toHaveURL(address);
    await expect(
      visitor.getByRole('heading', { name: 'This artifact is not available' }),
    ).toBeVisible();
    await expect(visitor.getByText(title)).toHaveCount(0);

    const { user } = await (
      await context.request.post('/api/auth/login', { data: { email, password } })
    ).json();
    await send(
      `/api/permissions/artifact/${artifact._id}`,
      {
        updated: [
          {
            type: 'user',
            id: user.id,
            name,
            email,
            source: 'local',
            accessRoleId: 'artifact_viewer',
          },
        ],
        removed: [],
      },
      'PUT',
    );
    const asked: string[] = [];
    visitor.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/artifacts')) asked.push(pathname);
    });
    await visitor.reload();
    await expect(shown).toHaveText('First half');
    expect(asked).toEqual([`${path}/versions/1/view`]);
    await expect(visitor).toHaveTitle(title);
    await expect(main.getByRole('heading', { level: 1, name: title })).toBeVisible();
    const scan = await new AxeBuilder({ page: visitor })
      .include('main')
      .exclude('iframe')
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(scan.violations).toEqual([]);

    /** With the keyboard alone, to the newest version and on to a chat about it. */
    await main.getByRole('button', { name: 'Show the newest version' }).press('Enter');
    await expect(shown).toHaveText('Full year');
    await expect(visitor).toHaveURL(`/a/${artifact.artifactId}?v=2`);
    await expect(main.getByRole('button', { name: 'Ask for a change' })).toHaveCount(0);

    /** Whoever may only look can go on with a copy, which is theirs and leaves the source alone. */
    await main.getByRole('button', { name: `Options for ${title}` }).press('Enter');
    await visitor.getByRole('menuitem', { name: 'Make a copy' }).press('Enter');
    const copy = visitor.getByRole('main', { name: `Copy of ${title}` });
    await expect(copy).toBeVisible();
    await expect(copy.frameLocator('iframe[src]').frameLocator('iframe').locator('h1')).toHaveText(
      'Full year',
    );
    await expect(copy.getByRole('button', { name: 'Ask for a change' })).toBeVisible();
    await expect(visitor).not.toHaveURL(new RegExp(artifact.artifactId));
    await copy.getByRole('button', { name: `Options for Copy of ${title}` }).press('Enter');
    /** The menu is visible before it focuses its first item, which would take the key instead. */
    await expect(visitor.getByRole('menuitem').first()).toBeFocused();
    await visitor.getByRole('menuitem', { name: 'Edit details' }).press('Enter');
    await expect(
      visitor.getByRole('dialog').getByRole('link', { name: `Copied from ${title}` }),
    ).toHaveAttribute('href', `/a/${artifact.artifactId}`);
    const source = await requestJson<{ artifact: { currentVersion: number } }>(page, {
      path,
      token,
    });
    expect(source.artifact.currentVersion).toBe(2);

    await page.goto(`/a/${artifact.artifactId}?v=2`);
    const own = page.getByRole('main', { name: title });
    await own.getByRole('button', { name: 'Ask for a change' }).press('Enter');
    await expect(page).toHaveURL('/c/new');
    const composer = page.getByRole('textbox', { name: 'Message input' });
    await expect(composer).toHaveValue(
      `Change the artifact "${title}" (${artifact.artifactId}) as follows: `,
    );
    await expect(composer).toBeFocused();
    await page.goBack();
    await expect(page).toHaveURL(`/a/${artifact.artifactId}?v=2`);
    await expect(own).toBeVisible();
  } finally {
    await context.close();
    await requestJson(page, { path, token, method: 'DELETE' }).catch(() => undefined);
    await cleanupUser(reader);
  }
});

test('a person finds, renames, archives and deletes artifacts with the keyboard', async ({
  page,
}) => {
  const [title, other, renamed] = ['Harvest 2026', 'Seed order', 'Harvest of 2026'];
  await page.goto('/c/new');
  const token = await getAccessToken(page);
  const made: string[] = [];
  const asked: string[] = [];
  const accessible = async (scope: string) => {
    const scan = await new AxeBuilder({ page })
      .include(scope)
      .withTags(['wcag2a', 'wcag2aa', 'wcag21aa'])
      .analyze();
    expect(scan.violations).toEqual([]);
  };
  try {
    for (const name of [title, other]) {
      const { artifact } = await requestJson<{ artifact: Listed }>(page, {
        path: '/api/artifacts',
        token,
        method: 'POST',
        body: {
          title: name,
          kind: 'html',
          files: [{ path: 'index.html', content: heading(name) }],
        },
      });
      made.push(artifact.artifactId);
    }
    page.on('request', (request) => {
      const { pathname } = new URL(request.url());
      if (pathname.startsWith('/api/artifacts')) asked.push(pathname);
    });
    await page.reload();
    await page.getByRole('button', { name: 'Artifacts', exact: true }).press('Enter');
    await expect(page).toHaveURL('/workspace/artifacts');
    const list = page.getByRole('main');
    const entry = (name: string) => list.getByRole('link', { name });
    const options = (name: string) => list.getByRole('button', { name: `Options for ${name}` });
    await expect(entry(title)).toBeVisible();
    await expect(entry(other)).toBeVisible();
    expect(asked).toEqual(['/api/artifacts']);
    await accessible('main');

    await list.getByRole('textbox', { name: 'Search artifacts' }).fill('harvest');
    await expect(entry(other)).toHaveCount(0);
    await expect(page).toHaveURL('/workspace/artifacts?q=harvest');
    await page.reload();
    await expect(entry(title)).toBeVisible();
    await expect(entry(other)).toHaveCount(0);

    const choose = async (name: string, action: string) => {
      await options(name).press('Enter');
      const item = page.getByRole('menuitem', { name: action });
      /** The menu is visible before it focuses its first item, which would take the key instead. */
      await expect(page.getByRole('menuitem').first()).toBeFocused();
      await item.press('Enter');
    };
    await choose(title, 'Edit details');
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByLabel('Title')).toBeFocused();
    await settle(dialog);
    await accessible('[role=dialog]');
    await dialog.getByLabel('Title').fill(renamed);
    await dialog.getByRole('button', { name: 'Save' }).press('Enter');
    await expect(entry(renamed)).toBeVisible();
    await expect(options(renamed)).toBeFocused();

    await choose(renamed, 'Archive');
    await expect(entry(renamed)).toHaveCount(0);
    await list.getByRole('tab', { name: 'Archived' }).press('Enter');
    await expect(entry(renamed)).toBeVisible();

    await choose(renamed, 'Delete');
    const question = page.getByRole('alertdialog');
    await settle(question);
    await accessible('[role=alertdialog]');
    await question.getByRole('button', { name: 'Delete' }).press('Enter');
    await expect(entry(renamed)).toHaveCount(0);
    await expect(question).toHaveCount(0);
  } finally {
    for (const id of made) {
      await requestJson(page, { path: `/api/artifacts/${id}`, token, method: 'DELETE' }).catch(
        () => undefined,
      );
    }
  }
});
