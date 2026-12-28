import type { PreToolUseHookInput } from '@librechat/agents';
import type { MCPToolAlias } from '~/tools/classification';
import { createToolNames, withPresentName } from './names';

const OLDER = 'getStock_action_aHR0cHM6Ly';
const PRESENT = 'getStock_action_YXBpLmV4YW';
const older: MCPToolAlias = { name: OLDER, aliasName: PRESENT, present: PRESENT };

const input = (toolName: string): PreToolUseHookInput => ({
  hook_event_name: 'PreToolUse',
  runId: 'run',
  toolName,
  toolInput: { sku: 'a' },
  toolUseId: 'call',
});

describe('createToolNames', () => {
  it('knows both names of an action, and which one is the present', () => {
    const names = createToolNames([older]);
    expect(names.present(OLDER)).toBe(PRESENT);
    expect(names.present(PRESENT)).toBe(PRESENT);
    expect(names.all(OLDER).sort()).toEqual([PRESENT, OLDER].sort());
  });

  it('sees an alias that a subagent adds later', () => {
    const aliases: MCPToolAlias[] = [];
    const names = createToolNames(aliases);
    expect(names.present(OLDER)).toBe(OLDER);
    aliases.push(older);
    expect(names.present(OLDER)).toBe(PRESENT);
  });

  it('keeps the name when two servers share the older one', () => {
    const other = 'getStock_action_c2hvcC5leG';
    const names = createToolNames([older, { name: OLDER, aliasName: other, present: other }]);
    expect(names.present(OLDER)).toBe(OLDER);
    expect(names.all(OLDER)).toEqual([OLDER, PRESENT, other]);
  });

  it('keeps the name of an MCP tool, whose names it also knows', () => {
    const names = createToolNames([{ name: 'search_mcp_a', aliasName: 'a_search_mcp_a' }]);
    expect(names.present('search_mcp_a')).toBe('search_mcp_a');
    expect(names.all('search_mcp_a')).toEqual(['search_mcp_a', 'a_search_mcp_a']);
  });
});

describe('withPresentName', () => {
  it('calls the hook once, with the present name and the same arguments', async () => {
    const hook = jest.fn(async () => ({}));
    const call = input(OLDER);
    await withPresentName(hook, createToolNames([older]))(call, new AbortController().signal);
    expect(hook).toHaveBeenCalledTimes(1);
    expect(hook).toHaveBeenCalledWith({ ...call, toolName: PRESENT }, expect.anything());
    expect(call.toolName).toBe(OLDER);
  });

  it('hands on the same input when there is nothing to change', async () => {
    const hook = jest.fn(async () => ({}));
    const call = input('read_file');
    await withPresentName(hook, createToolNames([older]))(call, new AbortController().signal);
    expect(hook.mock.calls[0]).toEqual([call, expect.anything()]);
  });
});
