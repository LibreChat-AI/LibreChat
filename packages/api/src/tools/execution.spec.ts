import { Constants } from '@librechat/agents';
import type { LCToolRegistry } from '@librechat/agents';
import { selectExecutionTools } from './execution';

describe('execution tool selection', () => {
  const registry: LCToolRegistry = new Map([
    ['calculator', { name: 'calculator', allowed_callers: ['code_execution'] }],
    ['google', { name: 'google', allowed_callers: ['code_execution'] }],
    ['wolfram', { name: 'wolfram', allowed_callers: ['code_execution'] }],
    ['direct', { name: 'direct' }],
  ]);
  const batch = {
    toolRegistry: registry,
    agentId: 'agent',
    userId: 'user',
    codeExecutionEnabled: true,
    isPTC: true,
    canLoadPTC: true,
    unavailable: new Map<string, string>(),
  };

  it('filters both requested and programmatic tools and preserves late preparation failures', () => {
    const unavailable = new Map<string, string>();
    const selected = selectExecutionTools({
      ...batch,
      unavailable,
      config: { filteredTools: ['calculator'] },
      toolNames: [
        Constants.PROGRAMMATIC_TOOL_CALLING,
        'calculator',
        'lookup_action_example_com',
        'web_search',
      ],
      activeCodeExecutionToolNames: new Set(['google', 'calculator']),
    });
    expect(selected.regularToolNames).toEqual(['web_search', 'google']);
    expect(selected.actionToolNames).toEqual(['lookup_action_example_com']);
    unavailable.set('web_search', 'Preparation failed');
    unavailable.set('calculator', 'Earlier notice');
    expect(selected.getUnavailable()).toEqual(
      new Map([
        ['web_search', 'Preparation failed'],
        ['calculator', 'Tool "calculator" is not available.'],
      ]),
    );
    expect(unavailable.get('calculator')).toBe('Earlier notice');
  });

  it('does not report hidden registry-only tools as requests or restore excluded tools', () => {
    const selected = selectExecutionTools({
      ...batch,
      config: { includedTools: ['google'], filteredTools: ['google'] },
      toolNames: ['google', 'execute_code', Constants.TOOL_SEARCH],
    });
    expect(selected.regularToolNames).toEqual(['google']);
    expect(selected.getUnavailable()).toBeUndefined();
  });

  it('loads only the requested ordinary tools without a programmatic caller', () => {
    const selected = selectExecutionTools({
      ...batch,
      isPTC: false,
      canLoadPTC: false,
      toolNames: ['calculator', Constants.BASH_TOOL, 'search_mcp_github'],
    });
    expect(selected.regularToolNames).toEqual(['calculator', 'search_mcp_github']);
    expect(selected.getUnavailable()).toBeUndefined();
  });
});
