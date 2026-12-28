import { Constants, actionDelimiter } from 'librechat-data-provider';
import { CHECK_BACKGROUND_TASK_NAME } from '~/agents/background';
import { splitUngivenTools } from './scope';

const mcp = `echo${Constants.mcp_delimiter}plain`;
const action = `get_weather${actionDelimiter}api_example_com`;
const registryOf = (...names: string[]) => new Map(names.map((name) => [name, { name }]));

describe('splitUngivenTools', () => {
  it('keeps the tools in the registry, deferred ones included, and refuses the others', () => {
    const toolRegistry = new Map([['calculator', { name: 'calculator', defer_loading: true }]]);

    expect(splitUngivenTools(['calculator', 'web_search'], { toolRegistry })).toEqual({
      toolNames: ['calculator'],
      refused: new Set(['web_search']),
    });
  });

  it('keeps a tool the model was offered when the agent has no registry', () => {
    const toolDefinitions = [{ name: 'skill' }, { name: 'read_file' }];

    expect(splitUngivenTools(['skill', 'read_file', 'calculator'], { toolDefinitions })).toEqual({
      toolNames: ['skill', 'read_file'],
      refused: new Set(['calculator']),
    });
  });

  it('keeps a tool that only one of the registry and the definitions holds', () => {
    const given = { toolRegistry: registryOf('calculator'), toolDefinitions: [{ name: 'skill' }] };

    expect(splitUngivenTools(['calculator', 'skill'], given)).toEqual({
      toolNames: ['calculator', 'skill'],
    });
  });

  it('refuses every other tool of an agent that was given nothing', () => {
    expect(splitUngivenTools(['calculator', 'no_such_tool'], {})).toEqual({
      toolNames: [],
      refused: new Set(['calculator', 'no_such_tool']),
    });
  });

  it('leaves MCP tools and the background poll to their own checks', () => {
    const names = [mcp, CHECK_BACKGROUND_TASK_NAME];

    expect(splitUngivenTools(names, {})).toEqual({ toolNames: names });
  });

  it('keeps the order of the batch', () => {
    const toolRegistry = registryOf('b', 'a');

    expect(splitUngivenTools(['a', 'x', 'b'], { toolRegistry }).toolNames).toEqual(['a', 'b']);
  });

  describe('action functions', () => {
    const other = `set_weather${actionDelimiter}api_example_com`;
    const elsewhere = `get_weather${actionDelimiter}api_example_org`;

    it.each([
      ['registry', { toolRegistry: registryOf(action) }],
      ['definitions', { toolDefinitions: [{ name: action }] }],
    ])('keeps the functions in the %s and refuses the others', (_, given) => {
      expect(splitUngivenTools([action, other, elsewhere], given)).toEqual({
        toolNames: [action],
        refused: new Set([other, elsewhere]),
      });
    });

    it('keeps a function whose operation is named like an MCP tool only when it was given', () => {
      const named = `get${Constants.mcp_delimiter}weather${actionDelimiter}api_example_com`;

      expect(splitUngivenTools([named], { toolRegistry: registryOf(named) })).toEqual({
        toolNames: [named],
      });
      expect(splitUngivenTools([named], {})).toEqual({
        toolNames: [],
        refused: new Set([named]),
      });
    });

    it('refuses every function of an agent that was given none', () => {
      expect(splitUngivenTools([action], { toolRegistry: registryOf('calculator') })).toEqual({
        toolNames: [],
        refused: new Set([action]),
      });
    });
  });
});
