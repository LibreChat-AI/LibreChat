import { expect, test } from '@playwright/test';
import type { Locator, Page } from '@playwright/test';
import { openAgentBuilder } from '../agents.helpers';
import { fetchJson, getAccessToken } from '../helpers';

const SERVER = 'e2e-memory';

type MCPToolEntry = {
  name: string;
  pluginKey: string;
  description?: string;
};

type MCPToolsResponse = {
  servers?: Record<
    string,
    {
      icon?: string;
      authenticated?: boolean;
      authConfig?: unknown[];
      tools?: MCPToolEntry[];
    }
  >;
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });

function compareCodeUnits(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}

async function waitForServerTools(page: Page): Promise<MCPToolEntry[]> {
  const token = await getAccessToken(page);
  let tools: MCPToolEntry[] = [];
  await expect
    .poll(
      async () => {
        const response = await fetchJson<MCPToolsResponse>(page, '/api/mcp/tools', token);
        tools = response.servers?.[SERVER]?.tools ?? [];
        return tools.length;
      },
      { timeout: 20000 },
    )
    .toBeGreaterThanOrEqual(2);
  return tools;
}

async function openServerDialog(page: Page, expectedTool: string): Promise<Locator> {
  const form = await openAgentBuilder(page);
  await form.getByRole('button', { name: 'Add tools', exact: true }).click();
  const library = page.getByRole('dialog', { name: 'Tool Library', exact: true });
  await expect(library).toBeVisible();
  await library.getByRole('textbox', { name: 'Search tools…' }).fill(SERVER);
  await library.getByRole('button', { name: 'Configure', exact: true }).first().click();

  const dialog = page.getByRole('dialog', { name: /e2e-memory|E2E Memory/i });
  await expect(dialog.getByRole('checkbox', { name: expectedTool, exact: true })).toBeVisible({
    timeout: 20000,
  });
  return dialog;
}

/** Reads the rendered MCP tool row names in DOM order via each row's accessible label. */
async function readDisplayedToolNames(dialog: Locator, expectedNames: string[]): Promise<string[]> {
  const known = new Set(expectedNames);
  const labels = await dialog
    .getByRole('checkbox')
    .evaluateAll((boxes) => boxes.map((box) => box.getAttribute('aria-labelledby') ?? ''))
    .then((ids) =>
      Promise.all(
        ids.map((id) => (id ? dialog.locator(`[id="${id}"]`).innerText() : Promise.resolve(''))),
      ),
    );
  return labels.filter((label) => known.has(label));
}

test.describe('MCP tool sorting in the agent editor', () => {
  test('@scenario:mcp-tools-sorted-alphabetically lists live MCP server tools in alphabetical order', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.goto('/c/new', { timeout: 10000 });
    const rawTools = await waitForServerTools(page);
    const rawNames = rawTools.map((tool) => tool.name);
    const expectedOrder = [...rawTools]
      .sort(
        (a, b) => collator.compare(a.name, b.name) || compareCodeUnits(a.pluginKey, b.pluginKey),
      )
      .map((tool) => tool.name);

    /** Guard against the fixture becoming pre-sorted and hiding a regression. */
    expect(rawNames).not.toEqual(expectedOrder);

    const dialog = await openServerDialog(page, expectedOrder[0]);
    const displayed = await readDisplayedToolNames(dialog, expectedOrder);
    expect(displayed).toEqual(expectedOrder);

    await dialog.getByRole('button', { name: 'Select all', exact: true }).click();
    for (const name of expectedOrder) {
      await expect(dialog.getByRole('checkbox', { name, exact: true })).toBeChecked();
    }
  });

  test('@scenario:mcp-tools-sorted-natural-case-insensitive sorts mixed-case and numeric tool names naturally', async ({
    page,
  }) => {
    test.setTimeout(120000);
    await page.route('**/api/mcp/tools', async (route) => {
      const response = await route.fetch();
      const body = (await response.json()) as MCPToolsResponse;
      if (body.servers?.[SERVER]) {
        body.servers[SERVER] = {
          ...body.servers[SERVER],
          tools: [
            {
              name: 'export_page_10',
              pluginKey: `export_page_10_mcp_${SERVER}`,
              description: 'Exports page 10.',
            },
            {
              name: 'Beta_tool',
              pluginKey: `Beta_tool_mcp_${SERVER}`,
              description: 'Runs Beta tool.',
            },
            {
              name: 'export_page_2',
              pluginKey: `export_page_2_mcp_${SERVER}`,
              description: 'Exports page 2.',
            },
            {
              name: 'alpha_tool',
              pluginKey: `alpha_tool_mcp_${SERVER}`,
              description: 'Runs alpha tool.',
            },
          ],
        };
      }
      await route.fulfill({ response, json: body });
    });

    const dialog = await openServerDialog(page, 'alpha_tool');
    const expected = ['alpha_tool', 'Beta_tool', 'export_page_2', 'export_page_10'];
    const displayed = await readDisplayedToolNames(dialog, expected);
    expect(displayed).toEqual(expected);

    await dialog.getByRole('checkbox', { name: 'export_page_2', exact: true }).click();
    await expect(
      dialog.getByRole('checkbox', { name: 'export_page_2', exact: true }),
    ).toBeChecked();
  });
});
