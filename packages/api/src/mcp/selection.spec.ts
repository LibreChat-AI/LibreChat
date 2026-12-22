import { Constants, Tools, actionDelimiter } from 'librechat-data-provider';
import { splitUnselectedMCPTools } from './selection';

const d = Constants.mcp_delimiter;
const alpha = `note${d}alpha`;
const beta = `note${d}beta`;
const registryOf = (...names: string[]) => new Map(names.map((name) => [name, { name }]));

describe('splitUnselectedMCPTools', () => {
  it('keeps the MCP tools of the agent, deferred ones included, and refuses the others', () => {
    const registry = new Map([[alpha, { name: alpha, defer_loading: true }]]);

    expect(splitUnselectedMCPTools([alpha, beta], registry)).toEqual({
      toolNames: [alpha],
      mcpRefused: new Set([beta]),
    });
  });

  it.each([
    ['no registry', undefined],
    ['an empty registry', registryOf()],
  ])('refuses every MCP tool with %s', (_label, registry) => {
    expect(splitUnselectedMCPTools([alpha, beta], registry)).toEqual({
      toolNames: [],
      mcpRefused: new Set([alpha, beta]),
    });
  });

  it.each([
    ['a whole server', `${Constants.mcp_all}${d}beta`],
    ['a server pin', `${Constants.mcp_server}${d}beta`],
    ['another spelling of a selected tool', `Note${d}alpha`],
    ['a tool whose own name looks like an action', `get${actionDelimiter}a${d}beta`],
    ['a name with a line break', `note\n${d}beta`],
  ])('refuses %s', (_label, name) => {
    expect(splitUnselectedMCPTools([name], registryOf(alpha))).toEqual({
      toolNames: [],
      mcpRefused: new Set([name]),
    });
  });

  it('leaves tools that are not MCP tools to their own checks', () => {
    const names = [Tools.web_search, `get${actionDelimiter}example`, `get${d}a${actionDelimiter}b`];

    expect(splitUnselectedMCPTools(names, undefined)).toEqual({ toolNames: names });
  });
});
