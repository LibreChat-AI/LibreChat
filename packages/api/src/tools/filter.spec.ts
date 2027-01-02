import { logger } from '@librechat/data-schemas';
import {
  createCatalogFilter,
  filterAdminTools,
  isAdminToolAllowed,
  isGovernedAdminTool,
  filterAdminExecutionTools,
  isAdminCatalogToolAllowed,
  resetAdminToolFilterLogCache,
} from './filter';

describe('admin tool filter', () => {
  beforeEach(() => {
    resetAdminToolFilterLogCache();
    jest.restoreAllMocks();
  });

  it('allows all tools when neither filteredTools nor includedTools is set or both are empty', () => {
    for (const config of [undefined, null, {}, { filteredTools: [], includedTools: [] }]) {
      expect(isAdminToolAllowed('calculator', config)).toBe(true);
      expect(isAdminToolAllowed('image_edit_oai', config)).toBe(true);
      expect(isAdminToolAllowed('ask_user_question', config)).toBe(true);
      expect(isAdminToolAllowed('send_message', config)).toBe(true);
    }
  });

  it('blocks governed plugins, toolkit children, and structured filenames under filteredTools', () => {
    const config = {
      filteredTools: ['calculator', 'image_gen_oai', 'GoogleSearch.js', 'send_message', 'unknown'],
    };

    expect(isAdminToolAllowed('calculator', config)).toBe(false);
    expect(isAdminToolAllowed('image_gen_oai', config)).toBe(false);
    expect(isAdminToolAllowed('image_edit_oai', config)).toBe(false);
    expect(isAdminToolAllowed('google', config)).toBe(false);
    expect(isAdminToolAllowed('send_message', config)).toBe(false);

    expect(isAdminToolAllowed('wolfram', config)).toBe(true);
    expect(isAdminToolAllowed('start_session', config)).toBe(true);
    expect(isAdminToolAllowed('gemini_image_gen', config)).toBe(true);
  });

  it('gives non-empty includedTools precedence over filteredTools without widening to non-governed tools', () => {
    const config = {
      includedTools: ['google', 'image_gen_oai'],
      filteredTools: ['google', 'image_gen_oai'],
    };

    expect(isAdminToolAllowed('google', config)).toBe(true);
    expect(isAdminToolAllowed('image_gen_oai', config)).toBe(true);
    expect(isAdminToolAllowed('image_edit_oai', config)).toBe(true);

    expect(isAdminToolAllowed('calculator', config)).toBe(false);
    expect(isAdminToolAllowed('ask_user_question', config)).toBe(false);
    expect(isAdminToolAllowed('github_compare', config)).toBe(false);
    expect(isAdminToolAllowed('send_message', config)).toBe(false);
    expect(isAdminToolAllowed('start_session', config)).toBe(false);
    expect(isAdminToolAllowed('gemini_image_gen', config)).toBe(false);

    const ungoverned = [
      'execute_code',
      'bash_tool',
      'read_file',
      'file_search',
      'web_search',
      'memory',
      'skill',
      'search_mcp_github',
      'sys__all__sys_mcp_github',
      'getWeather_action_api_example_com',
      'agent_builder',
      'artifact_tools',
      'schedule',
      'subscribe',
      'inspect',
      'tool_search',
      'constructor',
      '__proto__',
    ];
    for (const tool of ungoverned) {
      expect(isGovernedAdminTool(tool)).toBe(false);
      expect(isAdminToolAllowed(tool, config)).toBe(true);
      expect(isAdminToolAllowed(tool, { includedTools: ['unknown_only'] })).toBe(true);
    }
  });

  it('falls back to filteredTools when includedTools is empty and matches extra catalog aliases', () => {
    expect(
      isAdminToolAllowed('calculator', { includedTools: [], filteredTools: ['calculator'] }),
    ).toBe(false);
    expect(
      isAdminCatalogToolAllowed('example', { includedTools: ['Example.js'] }, ['Example.js']),
    ).toBe(true);
    expect(
      isAdminCatalogToolAllowed('example', { filteredTools: ['Example.js'] }, ['Example.js']),
    ).toBe(false);
  });

  it('checks filenames before loading and resolves the module name or toolkit after loading', () => {
    const files = ['Example.js', 'Example.test.js', 'Example.spec.js', 'Other.js'];
    const blocked = createCatalogFilter({ filteredTools: ['Example.js'] }, []);
    expect(files.filter(blocked.load)).toEqual(['Other.js']);
    const included = createCatalogFilter(
      { includedTools: ['example', 'kit'], filteredTools: ['Example.js', 'kit'] },
      [{ name: 'Kit', pluginKey: 'kit' }],
    );
    expect(files.filter(included.load)).toEqual(['Example.js', 'Other.js']);
    expect(included.allows('example', 'Example.js')).toBe(true);
    expect(included.allows('other', 'Other.js')).toBe(false);
    expect(included.allows('kit_child')).toBe(true);
  });

  it('logs one warning per agent and active filter rather than once per message', () => {
    const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const config = { filteredTools: ['calculator'] };

    const first = filterAdminTools(['calculator', 'web_search'], config, 'agent_1');
    const second = filterAdminTools(['calculator', 'web_search'], config, 'agent_1');
    const changed = filterAdminTools(
      ['calculator', 'google'],
      { filteredTools: ['calculator', 'google'] },
      'agent_1',
    );

    expect(first).toEqual({ allowed: ['web_search'], blocked: ['calculator'] });
    expect(second).toEqual({ allowed: ['web_search'], blocked: ['calculator'] });
    expect(changed).toEqual({ allowed: [], blocked: ['calculator', 'google'] });
    expect(warnSpy).toHaveBeenCalledTimes(2);
    expect(String(warnSpy.mock.calls[0][0])).toContain('agent_1');
    expect(String(warnSpy.mock.calls[0][0])).toContain('calculator');
  });

  it('builds unavailable notices for blocked execution-time tool requests', () => {
    const result = filterAdminExecutionTools(
      ['calculator', 'web_search'],
      { filteredTools: ['calculator'] },
      'agent_exec',
    );
    expect(result.allowed).toEqual(['web_search']);
    expect(result.unavailable.get('calculator')).toBe('Tool "calculator" is not available.');
  });
});
