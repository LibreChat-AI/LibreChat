import { toolApprovalHookConfigSchema, toolApprovalPolicySchema } from './config';
import { getToolApprovalConstraint } from './approval';

test.each([
  [{ enabled: true, mode: 'bypass', deny: ['delete_*'] }, 'delete_mcp_db', 'deny'],
  [{ enabled: true, mode: 'bypass', ask: ['*_mcp_db'] }, 'query_mcp_db', 'ask'],
  [{ enabled: true, mode: 'default', allow: ['query_mcp_db'] }, 'query_mcp_db', undefined],
  [{ enabled: true, mode: 'dontAsk' }, 'query_mcp_db', 'deny'],
  [{ enabled: true }, 'query_mcp_db', 'ask'],
  [{ enabled: false, deny: ['*'] }, 'query_mcp_db', undefined],
] as const)('projects the administrator constraint for %s', (policy, name, expected) => {
  expect(getToolApprovalConstraint(toolApprovalPolicySchema.parse(policy), name)).toBe(expected);
});

describe('toolApprovalHookConfigSchema', () => {
  test('accepts valid onLoadError policies and timeoutMs bounds', () => {
    expect(
      toolApprovalHookConfigSchema.parse({
        module: './hook.js',
        onLoadError: 'fail_closed',
        timeoutMs: 100,
      }),
    ).toMatchObject({ onLoadError: 'fail_closed', timeoutMs: 100 });
    expect(
      toolApprovalHookConfigSchema.parse({
        module: './hook.js',
        onLoadError: 'crash',
        timeoutMs: 300_000,
      }),
    ).toMatchObject({ onLoadError: 'crash', timeoutMs: 300_000 });
    expect(
      toolApprovalHookConfigSchema.parse({
        module: './hook.js',
        onLoadError: 'skip',
      }),
    ).toMatchObject({ onLoadError: 'skip' });
  });

  test('rejects invalid onLoadError policies and out-of-range or non-integer timeoutMs', () => {
    expect(() =>
      toolApprovalHookConfigSchema.parse({ module: './hook.js', onLoadError: 'ignore' }),
    ).toThrow();
    expect(() =>
      toolApprovalHookConfigSchema.parse({ module: './hook.js', timeoutMs: 99 }),
    ).toThrow();
    expect(() =>
      toolApprovalHookConfigSchema.parse({ module: './hook.js', timeoutMs: 300_001 }),
    ).toThrow();
    expect(() =>
      toolApprovalHookConfigSchema.parse({ module: './hook.js', timeoutMs: 150.5 }),
    ).toThrow();
  });
});
