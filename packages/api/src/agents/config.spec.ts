import { logger } from '@librechat/data-schemas';
import { exhibitsConfigSchema } from 'librechat-data-provider';
import type { TAgentsEndpoint } from 'librechat-data-provider';
import {
  resolveStreamLimits,
  resolveRecursionLimit,
  resolveSubagentMaxTurns,
  resolveModelTransportTimeouts,
} from './config';

describe('resolveRecursionLimit', () => {
  it('returns default 50 when no config or agent provided', () => {
    expect(resolveRecursionLimit(undefined, undefined)).toBe(50);
  });

  it('returns default 50 when config has no recursionLimit', () => {
    expect(resolveRecursionLimit({} as TAgentsEndpoint, {})).toBe(50);
  });

  it('uses yaml recursionLimit when set', () => {
    const config = { recursionLimit: 100 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, {})).toBe(100);
  });

  it('overrides with agent.recursion_limit when set', () => {
    const config = { recursionLimit: 100 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit: 200 })).toBe(200);
  });

  it('caps at maxRecursionLimit', () => {
    const config = { recursionLimit: 100, maxRecursionLimit: 150 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit: 200 })).toBe(150);
  });

  it('caps yaml default at maxRecursionLimit', () => {
    const config = { recursionLimit: 200, maxRecursionLimit: 100 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, {})).toBe(100);
  });

  it.each([0, -5, 2.5])('ignores agent.recursion_limit of %s', (recursion_limit) => {
    const config = { recursionLimit: 100 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit })).toBe(100);
  });

  it('does not cap when recursionLimit is within maxRecursionLimit', () => {
    const config = { recursionLimit: 50, maxRecursionLimit: 200 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit: 150 })).toBe(150);
  });

  it('allows agent to override downward below yaml default', () => {
    const config = { recursionLimit: 100 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit: 30 })).toBe(30);
  });

  it.each([0, -5, 2.5])('treats a yaml recursionLimit of %s as unset', (recursionLimit) => {
    const config = { recursionLimit } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, {})).toBe(50);
    expect(resolveRecursionLimit(config, { recursion_limit: 20 })).toBe(20);
  });

  it.each([0, 0.5, 2.5, -1])('ignores a maxRecursionLimit of %s', (maxRecursionLimit) => {
    const config = { recursionLimit: 100, maxRecursionLimit } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, {})).toBe(100);
    expect(resolveRecursionLimit(config, { recursion_limit: 200 })).toBe(200);
  });

  it('warns once per unusable config value', () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const config = { recursionLimit: 0.25, maxRecursionLimit: 0.75 } as TAgentsEndpoint;
    resolveRecursionLimit(config, {});
    resolveRecursionLimit(config, {});
    expect(warn).toHaveBeenCalledTimes(2);
    expect(warn.mock.calls.map(([message]) => String(message))).toEqual([
      expect.stringContaining('endpoints.agents.recursionLimit: 0.25'),
      expect.stringContaining('endpoints.agents.maxRecursionLimit: 0.75'),
    ]);
    warn.mockRestore();
  });

  it('does not cap when agent.recursion_limit equals maxRecursionLimit', () => {
    const config = { recursionLimit: 50, maxRecursionLimit: 150 } as TAgentsEndpoint;
    expect(resolveRecursionLimit(config, { recursion_limit: 150 })).toBe(150);
  });
});

describe('resolveSubagentMaxTurns', () => {
  it.each([
    [undefined, undefined, 16],
    [{ recursionLimit: 50, maxRecursionLimit: 1000 }, { recursion_limit: 500 }, 166],
    [{ recursionLimit: 300 }, {}, 100],
    [{ recursionLimit: 45 }, {}, 15],
    [{ recursionLimit: 300 }, { recursion_limit: 30 }, 10],
    [{ recursionLimit: 100, maxRecursionLimit: 150 }, { recursion_limit: 600 }, 50],
    [{ maxRecursionLimit: 20 }, {}, 6],
    [{ maxRecursionLimit: 2 }, {}, 0],
  ] as const)('limits turns for config %j and agent %j to %i', (config, agent, expected) => {
    expect(resolveSubagentMaxTurns(config, agent)).toBe(expected);
  });
});

describe('resolveModelTransportTimeouts', () => {
  it('uses finite defaults and preserves explicit overrides including zero', () => {
    expect(resolveModelTransportTimeouts(undefined)).toEqual({
      bodyTimeout: 900_000,
      headersTimeout: 300_000,
    });
    expect(
      resolveModelTransportTimeouts({
        modelResponseBodyTimeoutMs: 1_800_000,
        modelResponseHeadersTimeoutMs: 0,
      }),
    ).toEqual({ bodyTimeout: 1_800_000, headersTimeout: 0 });
  });
});

describe('resolveStreamLimits', () => {
  const CREATE_FILE_DEFAULT = { create_file: 131072 };

  it('ships only the create_file override when no yaml fields are set, so SDK defaults apply', () => {
    expect(resolveStreamLimits(undefined)).toEqual({
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
    });
    expect(resolveStreamLimits({} as TAgentsEndpoint)).toEqual({
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
    });
  });

  it('lets the tools that write artifacts take what their own limit allows, once there is a library', () => {
    const enabled = exhibitsConfigSchema.parse({ enabled: true, tools: { inlineLimit: 100 } });
    const limit = 2 * 100 * 1024;
    expect(resolveStreamLimits(undefined, enabled).maxToolCallArgBytesByTool).toEqual({
      ...CREATE_FILE_DEFAULT,
      create_artifact: limit,
      update_artifact: limit,
    });
    expect(
      resolveStreamLimits({ maxToolCallArgBytesByTool: { create_artifact: 0 } }, enabled)
        .maxToolCallArgBytesByTool,
    ).toMatchObject({ create_artifact: 0, update_artifact: limit });
    expect(resolveStreamLimits(undefined, exhibitsConfigSchema.parse({}))).toEqual({
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
    });
  });

  it('maps both global yaml fields onto the SDK streamLimits shape', () => {
    const config = {
      maxToolCallArgBytes: 131072,
      maxDeltaEventsPerTurn: 100000,
    } as TAgentsEndpoint;
    expect(resolveStreamLimits(config)).toEqual({
      maxToolCallArgBytes: 131072,
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
      maxDeltaEventsPerTurn: 100000,
    });
  });

  it('passes each global field independently, omitting the unset one', () => {
    expect(resolveStreamLimits({ maxToolCallArgBytes: 1024 } as TAgentsEndpoint)).toEqual({
      maxToolCallArgBytes: 1024,
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
    });
    expect(resolveStreamLimits({ maxDeltaEventsPerTurn: 5000 } as TAgentsEndpoint)).toEqual({
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
      maxDeltaEventsPerTurn: 5000,
    });
  });

  it('passes an explicit 0 through so admins can disable the SDK default', () => {
    expect(resolveStreamLimits({ maxToolCallArgBytes: 0 } as TAgentsEndpoint)).toEqual({
      maxToolCallArgBytes: 0,
      maxToolCallArgBytesByTool: CREATE_FILE_DEFAULT,
    });
  });

  it('merges yaml per-tool entries over the shipped create_file default', () => {
    expect(resolveStreamLimits({ maxToolCallArgBytesByTool: { my_mcp_tool: 32768 } })).toEqual({
      maxToolCallArgBytesByTool: { create_file: 131072, my_mcp_tool: 32768 },
    });
  });

  it('lets a yaml create_file entry replace the shipped default, including 0 to disable', () => {
    expect(resolveStreamLimits({ maxToolCallArgBytesByTool: { create_file: 262144 } })).toEqual({
      maxToolCallArgBytesByTool: { create_file: 262144 },
    });
    expect(resolveStreamLimits({ maxToolCallArgBytesByTool: { create_file: 0 } })).toEqual({
      maxToolCallArgBytesByTool: { create_file: 0 },
    });
  });
});
