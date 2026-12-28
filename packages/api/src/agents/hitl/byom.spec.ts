import { logger } from '@librechat/data-schemas';
import { MANUAL_SUBSCRIPTION_EVENT } from 'librechat-data-provider';
import type { CodeApprovalMode, CodeEnvironmentPermissionDecision } from 'librechat-data-provider';
import type { AttachedCodeEnvironmentPolicySettings } from './byom';
import type { GenerationJobMetadata } from '~/types/stream';
import {
  assertAttachedCodeEnvironmentApprovalSupported,
  buildAttachedCodeEnvironmentAdmissionHooks,
  collectAttachedCodeEnvironmentAgentIds,
  collectAttachedCodeApprovalPolicies,
  collectAttachedCodeRoutePolicies,
  collectAttachedCodeEnvironmentPolicySettings,
  createAttachedCodeEnvironmentPolicyHook,
  createConversationCodeApprovalModeSource,
  getCodeApprovalModeSince,
  createLiveCodeApprovalMode,
  isStatefulCodeEnvironmentToolName,
  markNativeCodeToolApprovalRequests,
  resolveAttachedCodeApprovalMode,
  resolvePersistedCodeApprovalMode,
  resolveInteractiveResumeApprovalMode,
  applyInteractiveResumeCodeApproval,
  getCodeApprovalPreservedFields,
  getUnrequestedCodeApprovalMode,
  getRunningCodeApprovalMode,
  getStartedCodeApprovalMode,
  isUnattendedRun,
} from './byom';
import { InMemoryEventTransport } from '~/stream/implementations/InMemoryEventTransport';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { GenerationJobManagerClass } from '~/stream/GenerationJobManager';
import { canAgentGraphPause } from './admission';

const signal = new AbortController().signal;

const fullAccessSettings: AttachedCodeEnvironmentPolicySettings = {
  configSchema: {
    permissions: {
      fileWrite: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
      commandExecution: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
    },
  },
};

describe('a mode chosen while the run runs', () => {
  const since = 1_000;
  const policies = [fullAccessSettings];
  const live = (
    read: () => Promise<{ mode?: CodeApprovalMode; changedAt?: number }>,
    initial: CodeApprovalMode | undefined = 'ask',
    onReadError?: (error: unknown) => void,
  ) => createLiveCodeApprovalMode({ initial, source: { since, read }, policies, onReadError });

  test('applies a choice stored after the run started', async () => {
    await expect(live(async () => ({ mode: 'fullAccess', changedAt: since + 1 }))()).resolves.toBe(
      'fullAccess',
    );
    await expect(
      live(async () => ({ mode: 'ask', changedAt: since }), 'fullAccess')(),
    ).resolves.toBe('ask');
  });

  test("keeps the run's own mode over a choice stored before it, or none", async () => {
    await expect(
      live(async () => ({ mode: 'ask', changedAt: since - 1 }), 'fullAccess')(),
    ).resolves.toBe('fullAccess');
    await expect(live(async () => ({ mode: 'ask' }), 'fullAccess')()).resolves.toBe('fullAccess');
  });

  test('asks when the choice cannot be read', async () => {
    const onReadError = jest.fn();
    const failure = new Error('unreachable');

    await expect(
      live(
        async () => {
          throw failure;
        },
        'fullAccess',
        onReadError,
      )(),
    ).resolves.toBe('ask');
    expect(onReadError).toHaveBeenCalledWith(failure);
  });

  test("asks for a choice the run's machines do not permit", async () => {
    const restricted = createLiveCodeApprovalMode({
      initial: 'ask',
      source: { since, read: async () => ({ mode: 'fullAccess', changedAt: since + 1 }) },
      policies: [{ configSchema: { permissions: {} } }],
    });

    await expect(restricted()).resolves.toBe('ask');
  });

  test('reads the choice again for every gated call, and only for gated calls', async () => {
    const read = jest
      .fn()
      .mockResolvedValueOnce({ mode: 'ask' })
      .mockResolvedValueOnce({ mode: 'fullAccess', changedAt: since + 1 });
    const settings = new Map([['attached-agent', fullAccessSettings]]);
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(settings.keys()),
      settings,
      'ask',
      true,
      live(read),
    );
    const call = (toolName: string) =>
      hook({ toolName, executingAgentId: 'attached-agent', toolInput: {} } as never, signal);

    await expect(call('bash_tool')).resolves.toMatchObject({ decision: 'ask' });
    await expect(call('read_file')).resolves.toEqual({});
    await expect(call('bash_tool')).resolves.toEqual({ decision: 'allow' });
    expect(read).toHaveBeenCalledTimes(2);
  });

  test('is read only for a run its owner follows', async () => {
    const read = jest.fn();
    const run = {
      jobCreatedAt: since,
      conversationId: 'convo-1',
      options: { req: { user: { id: 'user-1' } } },
    };

    expect(createConversationCodeApprovalModeSource({ run, read, follows: false })).toBeUndefined();
    expect(
      createConversationCodeApprovalModeSource({
        run: { ...run, jobCreatedAt: undefined },
        read,
        follows: true,
      }),
    ).toBeUndefined();
    const source = createConversationCodeApprovalModeSource({ run, read, follows: true });
    expect(source?.since).toBe(since);
    await source?.read();
    expect(read).toHaveBeenCalledWith('user-1', 'convo-1');
  });

  test("starts from the generation's job, else the request's turn", () => {
    const req = { turnStartedAt: since - 5 };
    expect(getCodeApprovalModeSince({ jobCreatedAt: since, options: { req } })).toBe(since);
    expect(getCodeApprovalModeSince({ options: { req } })).toBe(since - 5);
    expect(getCodeApprovalModeSince({})).toBeUndefined();
  });
});

describe('the mode a run reports to a client that attaches to it', () => {
  const attached = (
    fileWrite: CodeEnvironmentPermissionDecision,
    commandExecution: CodeEnvironmentPermissionDecision,
  ) => ({
    id: 'agent',
    codeExecutionContext: {
      environmentType: 'attached',
      codeEnvironmentConfigSchema: fullAccessSettings.configSchema,
      codeEnvironmentSettings: { permissions: { fileWrite, commandExecution } },
    },
  });

  test('a request that names no mode, or an unknown one, starts on ask', () => {
    expect(getStartedCodeApprovalMode(undefined)).toBe('ask');
    expect(getStartedCodeApprovalMode('yolo')).toBe('ask');
    expect(getStartedCodeApprovalMode('fullAccess')).toBe('fullAccess');
  });

  test('a machine configured to allow without asking is never reported as asking', () => {
    const unrequested = (...agents: Parameters<typeof getUnrequestedCodeApprovalMode>[1]) =>
      getUnrequestedCodeApprovalMode(undefined, agents);
    expect(unrequested(attached('ask', 'ask'))).toBeUndefined();
    expect(unrequested(attached('deny', 'ask'))).toBeUndefined();
    expect(unrequested(attached('allow', 'ask'))).toBe('acceptEdits');
    expect(unrequested(attached('allow', 'allow'))).toBe('fullAccess');
    expect(unrequested(attached('ask', 'ask'), { ...attached('ask', 'allow'), id: 'other' })).toBe(
      'fullAccess',
    );
    expect(unrequested({ id: 'agent' }, null)).toBeUndefined();
    expect(getUnrequestedCodeApprovalMode('ask', [attached('allow', 'allow')])).toBeUndefined();
  });

  const job = (
    metadata: Partial<GenerationJobMetadata> = {},
  ): Parameters<typeof getRunningCodeApprovalMode>[0]['job'] => ({
    createdAt: 1_000,
    metadata: {
      userId: 'owner',
      conversationId: 'conversation',
      codeApprovalMode: 'ask',
      ...metadata,
    },
  });
  const running = (
    read: Parameters<typeof getRunningCodeApprovalMode>[0]['read'],
    metadata?: Partial<GenerationJobMetadata>,
    active = true,
  ) => getRunningCodeApprovalMode({ job: job(metadata), active, read });

  test('follows a later choice of the owner and ignores one stored before the run', async () => {
    const read = jest.fn().mockResolvedValue({ mode: 'fullAccess', changedAt: 1_000 });
    await expect(running(read)).resolves.toBe('fullAccess');
    expect(read).toHaveBeenCalledWith('owner', 'conversation');
    for (const stored of [{ mode: 'fullAccess', changedAt: 999 }, { mode: 'fullAccess' }, {}]) {
      read.mockResolvedValue(stored);
      await expect(running(read)).resolves.toBe('ask');
    }
  });

  test('counts from the time a queued message was sent, although a trigger started it', async () => {
    const metadata = { codeApprovalModeSentAt: 500, trigger: {} };
    const read = jest.fn().mockResolvedValue({ mode: 'fullAccess', changedAt: 500 });
    await expect(running(read, metadata)).resolves.toBe('fullAccess');
    read.mockResolvedValue({ mode: 'fullAccess', changedAt: 499 });
    await expect(running(read, metadata)).resolves.toBe('ask');
  });

  test('a settled run, an unattended run and an older job report without reading the conversation', async () => {
    const read = jest.fn();
    await expect(running(read, { scheduleId: 'schedule-1' })).resolves.toBe('ask');
    await expect(running(read, { codeApprovalMode: undefined })).resolves.toBeUndefined();
    await expect(running(read, {}, false)).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
  });

  test('a conversation that cannot be read still reports the recorded mode', async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => logger);
    const read = jest.fn().mockRejectedValue(new Error('unavailable: private detail'));
    await expect(running(read)).resolves.toBe('ask');
    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private detail');
    warn.mockRestore();
  });
});

describe('full access', () => {
  test('allows native writes and commands while preserving mandatory skill review', async () => {
    const settings = new Map([['attached-agent', fullAccessSettings]]);
    const mode = resolveAttachedCodeApprovalMode('fullAccess', settings.values());
    const hook = createAttachedCodeEnvironmentPolicyHook(new Set(settings.keys()), settings, mode);
    for (const toolName of ['create_file', 'edit_file', 'bash_tool', 'execute_code']) {
      await expect(
        hook(
          {
            toolName,
            executingAgentId: 'attached-agent',
            toolInput: { path: 'output.txt' },
          } as never,
          signal,
        ),
      ).resolves.toEqual({ decision: 'allow' });
    }
    await expect(
      hook(
        {
          toolName: 'create_file',
          executingAgentId: 'attached-agent',
          toolInput: { path: 'skills/reviewer/SKILL.md' },
        } as never,
        signal,
      ),
    ).resolves.toMatchObject({ decision: 'ask' });
    await expect(hook({ toolName: 'bash_tool' } as never, signal)).resolves.toMatchObject({
      decision: 'deny',
    });
    await expect(
      hook({ toolName: 'mcp_example', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toEqual({});
  });

  test.each([false, true])(
    'rejects restrictive siblings regardless of traversal order: %s',
    (reverse) => {
      const entries: Array<[string, AttachedCodeEnvironmentPolicySettings]> = [
        ['permissive', fullAccessSettings],
        [
          'restricted',
          { configSchema: { permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } } } },
        ],
      ];
      expect(() =>
        resolveAttachedCodeApprovalMode(
          'fullAccess',
          new Map(reverse ? entries.reverse() : entries).values(),
        ),
      ).toThrow('not permitted');
    },
  );

  test('rechecks changed and newly discovered machine restrictions before execution', async () => {
    const settings = new Map([['attached-agent', fullAccessSettings]]);
    const attachedIds = new Set(settings.keys());
    const hook = createAttachedCodeEnvironmentPolicyHook(
      attachedIds,
      settings,
      resolveAttachedCodeApprovalMode('fullAccess', settings.values()),
    );
    settings.set('attached-agent', {
      ...fullAccessSettings,
      settings: { permissions: { commandExecution: 'deny' } },
    });
    await expect(
      hook({ toolName: 'bash_tool', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'deny' });
    attachedIds.add('lazy-agent');
    settings.set('lazy-agent', {});
    await expect(
      hook({ toolName: 'bash_tool', executingAgentId: 'lazy-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'ask' });
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', settings.values(), false)).toThrow(
      'not permitted',
    );
  });
});

test('identifies every built-in tool that can touch a stateful code target', () => {
  for (const toolName of [
    'read_file',
    'write_file',
    'edit_file',
    'create_file',
    'bash_tool',
    'execute_code',
    'search_workspace',
    'list_workspace_files',
  ]) {
    expect(isStatefulCodeEnvironmentToolName(toolName)).toBe(true);
  }
  expect(isStatefulCodeEnvironmentToolName('mcp__github__create_issue')).toBe(false);
});

describe('markNativeCodeToolApprovalRequests', () => {
  const payload = {
    type: 'tool_approval' as const,
    action_requests: [
      { name: 'create_file', arguments: { path: 'one.ts' }, tool_call_id: 'call-1' },
    ],
    review_configs: [
      {
        action_name: 'create_file',
        tool_call_id: 'call-1',
        allowed_decisions: ['approve' as const],
      },
    ],
  };

  test('marks a server-registered native code tool', () => {
    expect(
      markNativeCodeToolApprovalRequests(payload, [
        { toolDefinitions: [{ name: 'create_file', toolType: 'builtin' }] },
      ]).action_requests[0],
    ).toMatchObject({ source: 'librechat_code' });
  });

  test('keeps a same-name user tool generic and strips a forged source', () => {
    const forged = {
      ...payload,
      action_requests: [{ ...payload.action_requests[0], source: 'librechat_code' as const }],
    };
    expect(
      markNativeCodeToolApprovalRequests(forged, [
        { toolDefinitions: [{ name: 'create_file', toolType: 'action' }] },
      ]).action_requests[0],
    ).not.toHaveProperty('source');
  });

  test('falls back to generic when reachable agents expose conflicting definitions', () => {
    expect(
      markNativeCodeToolApprovalRequests(payload, [
        { toolDefinitions: [{ name: 'create_file', toolType: 'builtin' }] },
        { toolRegistry: new Map([['create_file', { name: 'create_file', toolType: 'mcp' }]]) },
      ]).action_requests[0],
    ).not.toHaveProperty('source');
  });
});

describe('createAttachedCodeEnvironmentPolicyHook', () => {
  test.each(['bash_tool', 'run_tools_with_bash'])(
    'asks before a shell action in an attached environment: %s',
    async (toolName) => {
      const hook = createAttachedCodeEnvironmentPolicyHook(new Set(['attached-agent']));

      await expect(
        hook({ toolName, executingAgentId: 'attached-agent' } as never, signal),
      ).resolves.toEqual({
        decision: 'ask',
        reason: `${toolName} can modify your attached code environment`,
      });
    },
  );

  test('allows the baseline policy to auto-approve read-only coding actions', async () => {
    const hook = createAttachedCodeEnvironmentPolicyHook(new Set(['attached-agent']));

    await expect(
      hook({ toolName: 'read_file', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toEqual({});
  });

  test('does not apply the BYOM baseline to a managed-environment sibling agent', async () => {
    const hook = createAttachedCodeEnvironmentPolicyHook(new Set(['attached-agent']));

    await expect(
      hook({ toolName: 'bash_tool', executingAgentId: 'managed-agent' } as never, signal),
    ).resolves.toEqual({});
  });

  test('fails closed when a risky call cannot be attributed to an agent', async () => {
    const hook = createAttachedCodeEnvironmentPolicyHook(new Set(['attached-agent']));

    await expect(hook({ toolName: 'write_file' } as never, signal)).resolves.toMatchObject({
      decision: 'deny',
    });
  });

  test.each(['create_file', 'edit_file'])(
    'asks before the canonical host file action %s',
    async (toolName) => {
      const hook = createAttachedCodeEnvironmentPolicyHook(new Set(['attached-agent']));

      await expect(
        hook({ toolName, executingAgentId: 'attached-agent' } as never, signal),
      ).resolves.toMatchObject({ decision: 'ask' });
    },
  );
  test('applies admin-exposed environment settings by permission category', async () => {
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(['attached-agent']),
      new Map([
        [
          'attached-agent',
          {
            configSchema: {
              permissions: {
                fileWrite: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
                commandExecution: { allowed: ['ask', 'deny'], default: 'ask' },
              },
            },
            settings: {
              permissions: { fileWrite: 'allow' as const, commandExecution: 'deny' as const },
            },
          },
        ],
      ]),
    );

    await expect(
      hook({ toolName: 'write_file', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toEqual({ decision: 'allow' });
    await expect(
      hook({ toolName: 'bash_tool', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'deny' });
  });

  test('accept edits allows workspace writes but continues asking for commands', async () => {
    const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
      [
        'attached-agent',
        {
          configSchema: {
            permissions: {
              fileWrite: { allowed: ['allow', 'ask'], default: 'ask' },
              commandExecution: { allowed: ['allow', 'ask'], default: 'ask' },
            },
          },
        },
      ],
    ]);
    const mode = resolveAttachedCodeApprovalMode('acceptEdits', settings.values());
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(['attached-agent']),
      settings,
      mode,
    );

    await expect(
      hook({ toolName: 'write_file', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toEqual({ decision: 'allow' });
    await expect(
      hook({ toolName: 'bash_tool', executingAgentId: 'attached-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'ask' });
  });

  test('rejects accept edits when the attached machine excludes file-write allow', () => {
    expect(() =>
      resolveAttachedCodeApprovalMode('acceptEdits', [
        {
          configSchema: {
            permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } },
          },
        },
      ]),
    ).toThrow('not permitted');
  });

  test('keeps a restrictive sibling asking without disabling accept edits elsewhere', async () => {
    const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
      [
        'permissive-agent',
        {
          configSchema: {
            permissions: { fileWrite: { allowed: ['allow', 'ask'], default: 'ask' } },
          },
        },
      ],
      [
        'restrictive-agent',
        {
          configSchema: {
            permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } },
          },
        },
      ],
    ]);
    const mode = resolveAttachedCodeApprovalMode('acceptEdits', settings.values());
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(['permissive-agent', 'restrictive-agent']),
      settings,
      mode,
    );

    await expect(
      hook({ toolName: 'write_file', executingAgentId: 'permissive-agent' } as never, signal),
    ).resolves.toEqual({ decision: 'allow' });
    await expect(
      hook({ toolName: 'write_file', executingAgentId: 'restrictive-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'ask' });
  });

  test('applies a restrictive policy discovered after lazy agent resolution', async () => {
    const attachedIds = new Set<string>(['eager-agent']);
    const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
      [
        'eager-agent',
        {
          configSchema: {
            permissions: { fileWrite: { allowed: ['allow', 'ask'], default: 'ask' } },
          },
        },
      ],
    ]);
    const mode = resolveAttachedCodeApprovalMode('acceptEdits', settings.values());
    const hook = createAttachedCodeEnvironmentPolicyHook(attachedIds, settings, mode);

    attachedIds.add('lazy-agent');
    settings.set('lazy-agent', {
      configSchema: {
        permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } },
      },
    });

    await expect(
      hook({ toolName: 'write_file', executingAgentId: 'lazy-agent' } as never, signal),
    ).resolves.toMatchObject({ decision: 'ask' });
  });

  test('rejects an explicit mode when approvals are disabled by the administrator', () => {
    expect(resolveAttachedCodeApprovalMode('ask', [], false)).toBeUndefined();
    expect(() => resolveAttachedCodeApprovalMode('acceptEdits', [], false)).toThrow(
      'not permitted',
    );
    expect(resolveAttachedCodeApprovalMode(undefined, [], false)).toBeUndefined();
  });

  test.each(['create_file', 'edit_file'])(
    'keeps persistent skill write %s approval-gated when BYOM file writes are allowed',
    async (toolName) => {
      const hook = createAttachedCodeEnvironmentPolicyHook(
        new Set(['attached-agent']),
        new Map([
          [
            'attached-agent',
            {
              configSchema: {
                permissions: {
                  fileWrite: { allowed: ['allow', 'ask'], default: 'ask' },
                },
              },
              settings: { permissions: { fileWrite: 'allow' as const } },
              skillAuthoringAvailable: true,
            },
          ],
        ]),
      );

      await expect(
        hook(
          {
            toolName,
            toolInput: { path: 'skills/reviewer/SKILL.md' },
            executingAgentId: 'attached-agent',
          } as never,
          signal,
        ),
      ).resolves.toEqual({
        decision: 'ask',
        reason: `${toolName} can modify a persistent LibreChat skill`,
      });
      await expect(
        hook(
          {
            toolName,
            toolInput: { path: '/mnt/data/output.txt' },
            executingAgentId: 'attached-agent',
          } as never,
          signal,
        ),
      ).resolves.toEqual({ decision: 'allow' });
    },
  );

  test.each([
    '/skills/reviewer/SKILL.md',
    './skills/reviewer/SKILL.md',
    'skills\\reviewer\\SKILL.md',
    'workspace/../skills/reviewer/SKILL.md',
  ])('applies the BYOM file policy to sandbox-routed path %s', async (filePath) => {
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(['attached-agent']),
      new Map([
        [
          'attached-agent',
          {
            configSchema: {
              permissions: { fileWrite: { allowed: ['ask', 'deny'], default: 'deny' } },
            },
            settings: { permissions: { fileWrite: 'deny' as const } },
            skillAuthoringAvailable: true,
          },
        ],
      ]),
    );

    await expect(
      hook(
        {
          toolName: 'create_file',
          toolInput: { path: filePath },
          executingAgentId: 'attached-agent',
        } as never,
        signal,
      ),
    ).resolves.toMatchObject({ decision: 'deny' });
  });
});

describe('buildAttachedCodeEnvironmentAdmissionHooks', () => {
  const bypassPolicy = { enabled: true, mode: 'bypass' as const };

  test('does not classify allow/deny-only BYOM tools as pause-capable', () => {
    const attachedIds = new Set(['attached-agent']);
    const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
      [
        'attached-agent',
        {
          configSchema: {
            permissions: {
              fileWrite: { allowed: ['allow', 'ask', 'deny'], default: 'ask' },
              commandExecution: {
                allowed: ['allow', 'ask', 'deny'],
                default: 'ask',
              },
            },
          },
          settings: {
            permissions: { fileWrite: 'allow' as const, commandExecution: 'deny' as const },
          },
          skillAuthoringAvailable: true,
        },
      ],
    ]);
    const hooks = buildAttachedCodeEnvironmentAdmissionHooks(attachedIds, settings);

    expect(
      canAgentGraphPause({
        policy: bypassPolicy,
        agents: [{ id: 'attached-agent', tools: ['write_file', 'bash_tool'] }],
        resolvedProgrammaticHooks: hooks,
      }),
    ).toBe(false);
    expect(
      canAgentGraphPause({
        policy: bypassPolicy,
        agents: [{ id: 'attached-agent', tools: ['create_file'] }],
        resolvedProgrammaticHooks: hooks,
      }),
    ).toBe(true);
  });

  test.each([
    ['deny', 'ask', 'deny'],
    ['allow', 'deny', 'deny'],
    ['allow', 'ask', 'ask'],
    ['ask', 'allow', 'ask'],
    ['allow', 'allow', 'allow'],
  ] as const)(
    'worktree lifecycle combines file %s and command %s as %s',
    async (file, command, decision) => {
      const agent = 'attached-agent';
      const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
        [
          agent,
          {
            configSchema: {
              permissions: {
                fileWrite: { allowed: ['allow', 'ask', 'deny'], default: file },
                commandExecution: { allowed: ['allow', 'ask', 'deny'], default: command },
              },
            },
            worktreeLifecycleAvailable: true,
          },
        ],
      ]);
      const hook = createAttachedCodeEnvironmentPolicyHook(new Set([agent]), settings);
      await expect(
        hook(
          { toolName: 'remove_worktree', executingAgentId: agent } as never,
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ decision });
    },
  );

  test('scopes BYOM pause capability to the attached agent that can ask', () => {
    const attachedIds = new Set(['attached-agent']);
    const hooks = buildAttachedCodeEnvironmentAdmissionHooks(
      attachedIds,
      new Map<string, AttachedCodeEnvironmentPolicySettings>([
        [
          'attached-agent',
          {
            configSchema: {
              permissions: {
                commandExecution: { allowed: ['allow', 'ask'], default: 'allow' },
              },
            },
            settings: { permissions: { commandExecution: 'allow' as const } },
          },
        ],
      ]),
    );

    expect(
      canAgentGraphPause({
        policy: bypassPolicy,
        agents: [
          { id: 'attached-agent', tools: ['read_file'] },
          { id: 'managed-agent', tools: ['bash_tool'] },
        ],
        resolvedProgrammaticHooks: hooks,
      }),
    ).toBe(false);
  });

  test('keeps the safe default ask-capable when no user setting is configured', () => {
    const attachedIds = new Set(['attached-agent']);
    expect(
      canAgentGraphPause({
        policy: bypassPolicy,
        agents: [{ id: 'attached-agent', tools: ['bash_tool'] }],
        resolvedProgrammaticHooks: buildAttachedCodeEnvironmentAdmissionHooks(attachedIds),
      }),
    ).toBe(true);
  });

  test('does not add a skill pause branch when skill authoring is unavailable', () => {
    const attachedIds = new Set(['attached-agent']);
    const settings = new Map<string, AttachedCodeEnvironmentPolicySettings>([
      [
        'attached-agent',
        {
          configSchema: {
            permissions: { fileWrite: { allowed: ['allow', 'deny'], default: 'allow' } },
          },
          settings: { permissions: { fileWrite: 'allow' } },
          skillAuthoringAvailable: false,
        },
      ],
    ]);
    expect(
      canAgentGraphPause({
        policy: bypassPolicy,
        agents: [{ id: 'attached-agent', tools: ['create_file', 'edit_file'] }],
        resolvedProgrammaticHooks: buildAttachedCodeEnvironmentAdmissionHooks(
          attachedIds,
          settings,
        ),
      }),
    ).toBe(false);
  });
});

describe('collectAttachedCodeEnvironmentAgentIds', () => {
  test('finds attached agents across eager and graph subagents without including managed agents', () => {
    const agents = [
      {
        id: 'root',
        codeExecutionContext: { environmentType: 'managed' },
        subagentAgentConfigs: [
          {
            id: 'attached-child',
            skillAuthoringAvailable: true,
            codeExecutionContext: {
              environmentType: 'attached',
              codeEnvironmentSettings: { permissions: { fileWrite: 'allow' as const } },
            },
          },
        ],
        lazySubagentConfigs: [
          {
            id: 'attached-lazy',
            skillAuthoringAvailable: true,
            codeExecutionContext: { environmentType: 'attached' },
          },
        ],
        subagentGraphConfigs: [
          {
            memberConfigs: [
              { id: 'managed-member', codeExecutionContext: { environmentType: 'managed' } },
              { id: 'attached-member', codeExecutionContext: { environmentType: 'attached' } },
            ],
          },
        ],
      },
    ];

    expect(collectAttachedCodeEnvironmentAgentIds(agents)).toEqual(
      new Set(['attached-child', 'attached-lazy', 'attached-member']),
    );
    expect(collectAttachedCodeEnvironmentPolicySettings(agents).get('attached-child')).toEqual({
      configSchema: undefined,
      settings: { permissions: { fileWrite: 'allow' } },
      skillAuthoringAvailable: true,
    });
    expect(collectAttachedCodeEnvironmentPolicySettings(agents).get('attached-lazy')).toEqual({
      configSchema: undefined,
      settings: undefined,
      skillAuthoringAvailable: true,
    });
  });
});

describe('collectAttachedCodeApprovalPolicies', () => {
  const acceptEditsMachine = {
    environmentType: 'attached',
    codeEnvironmentConfigSchema: fullAccessSettings.configSchema,
    codeEnvironmentSettings: { permissions: { fileWrite: 'allow' as const } },
  };

  test('validates a mode against a fallback-routable child by its per-call machines', () => {
    const agents = [
      {
        id: 'root',
        codeExecutionContext: { environmentType: 'managed' },
        lazySubagentConfigs: [
          {
            id: 'reviewer',
            codeExecutionChoices: [{ environmentType: 'managed' }, acceptEditsMachine],
          },
        ],
      },
    ];

    /** Default routes alone see no attached target, so the mode would only gate at `ask`. */
    expect(
      resolveAttachedCodeApprovalMode(
        'acceptEdits',
        collectAttachedCodeEnvironmentPolicySettings(agents).values(),
      ),
    ).toBe('ask');
    expect(
      resolveAttachedCodeApprovalMode('acceptEdits', collectAttachedCodeApprovalPolicies(agents)),
    ).toBe('acceptEdits');
  });

  test('lets an asking per-call machine make a permissive-by-default child pause-capable', () => {
    const agents = [
      {
        id: 'reviewer',
        codeExecutionContext: {
          ...acceptEditsMachine,
          codeEnvironmentSettings: {
            permissions: { fileWrite: 'allow' as const, commandExecution: 'allow' as const },
          },
        },
        codeExecutionChoices: [
          {
            environmentType: 'attached',
            codeEnvironmentConfigSchema: fullAccessSettings.configSchema,
          },
        ],
      },
    ];
    const ids = collectAttachedCodeEnvironmentAgentIds(agents);
    const settings = collectAttachedCodeEnvironmentPolicySettings(agents);
    const pausing = (hooks: ReturnType<typeof buildAttachedCodeEnvironmentAdmissionHooks>) =>
      hooks.flatMap((hook) => hook.toolNames ?? []);

    expect(pausing(buildAttachedCodeEnvironmentAdmissionHooks(ids, settings))).not.toContain(
      'bash_tool',
    );
    expect(
      pausing(
        buildAttachedCodeEnvironmentAdmissionHooks(
          ids,
          settings,
          undefined,
          collectAttachedCodeRoutePolicies(agents),
        ),
      ),
    ).toContain('bash_tool');
  });

  test('does not treat a missing default as asking when every per-call machine decides', () => {
    const decides = {
      environmentType: 'attached',
      codeEnvironmentConfigSchema: fullAccessSettings.configSchema,
      codeEnvironmentSettings: {
        permissions: { fileWrite: 'allow' as const, commandExecution: 'deny' as const },
      },
    };
    const agents = [{ id: 'reviewer', codeExecutionChoices: [decides, decides] }];

    expect(
      buildAttachedCodeEnvironmentAdmissionHooks(
        collectAttachedCodeEnvironmentAgentIds(agents),
        collectAttachedCodeEnvironmentPolicySettings(agents),
        undefined,
        collectAttachedCodeRoutePolicies(agents),
      ),
    ).toEqual([]);
  });

  test('requires every machine a child may be routed to before granting full access', () => {
    const agents = [
      {
        id: 'reviewer',
        codeExecutionContext: { ...acceptEditsMachine, codeEnvironmentSettings: undefined },
        codeExecutionChoices: [
          {
            environmentType: 'attached',
            codeEnvironmentConfigSchema: fullAccessSettings.configSchema,
          },
          { environmentType: 'attached' },
        ],
      },
    ];

    expect(collectAttachedCodeApprovalPolicies(agents)).toHaveLength(3);
    expect(() =>
      resolveAttachedCodeApprovalMode('fullAccess', collectAttachedCodeApprovalPolicies(agents)),
    ).toThrow('not permitted');
  });
});

describe('assertAttachedCodeEnvironmentApprovalSupported', () => {
  test('rejects attached environments on callers without an approval/resume surface', () => {
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({
        hasAttachedCodeEnvironment: true,
        hitlCapable: false,
        approvalExplicitlyDisabled: false,
      }),
    ).toThrow('Attached code environments require a tool-approval capable client');
  });

  test('allows the admin emergency override and non-attached environments', () => {
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({
        hasAttachedCodeEnvironment: true,
        hitlCapable: false,
        approvalExplicitlyDisabled: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({
        hasAttachedCodeEnvironment: false,
        hitlCapable: false,
        approvalExplicitlyDisabled: false,
      }),
    ).not.toThrow();
  });

  test('rejects an attached environment in a run that carries no machine policy', () => {
    const unguarded = {
      hasAttachedCodeEnvironment: true,
      approvalExplicitlyDisabled: false,
      guarded: false,
    };

    for (const caller of [
      { hitlCapable: true },
      { hitlCapable: false },
      { hitlCapable: false, refuses: true },
    ]) {
      expect(() =>
        assertAttachedCodeEnvironmentApprovalSupported({ ...unguarded, ...caller }),
      ).toThrow('built without its approval policy');
    }
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({
        ...unguarded,
        hitlCapable: true,
        approvalExplicitlyDisabled: true,
      }),
    ).not.toThrow();
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({
        ...unguarded,
        hitlCapable: true,
        hasAttachedCodeEnvironment: false,
      }),
    ).not.toThrow();
  });
});

describe('a caller that refuses approval instead of waiting for it', () => {
  test('is let through with an attached environment, and only when it says so', () => {
    const caller = {
      hasAttachedCodeEnvironment: true,
      hitlCapable: false,
      approvalExplicitlyDisabled: false,
    };

    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({ ...caller, refuses: true }),
    ).not.toThrow();
    expect(() =>
      assertAttachedCodeEnvironmentApprovalSupported({ ...caller, refuses: false }),
    ).toThrow('Attached code environments require a tool-approval capable client');
  });

  test.each([
    ['ask', undefined, 'bash_tool', 'output.txt', 'deny'],
    ['allow', undefined, 'bash_tool', 'output.txt', 'allow'],
    ['deny', undefined, 'bash_tool', 'output.txt', 'deny'],
    ['ask', 'fullAccess', 'bash_tool', 'output.txt', 'allow'],
    ['ask', 'fullAccess', 'edit_file', 'skills/reviewer/SKILL.md', 'deny'],
    ['ask', 'acceptEdits', 'edit_file', 'output.txt', 'allow'],
    ['ask', 'acceptEdits', 'bash_tool', 'output.txt', 'deny'],
  ] as const)(
    'a machine set to %s under mode %s gives %s on %s: %s',
    async (configured, requested, toolName, path, expected) => {
      const settings = new Map([
        [
          'attached-agent',
          {
            ...fullAccessSettings,
            settings: { permissions: { fileWrite: configured, commandExecution: configured } },
            skillAuthoringAvailable: true,
          },
        ],
      ]);
      const mode = resolveAttachedCodeApprovalMode(requested, settings.values());
      const input = { toolName, executingAgentId: 'attached-agent', toolInput: { path } } as never;
      const attended = await createAttachedCodeEnvironmentPolicyHook(
        new Set(settings.keys()),
        settings,
        mode,
      )(input, signal);
      const refusing = await createAttachedCodeEnvironmentPolicyHook(
        new Set(settings.keys()),
        settings,
        mode,
        false,
      )(input, signal);

      expect(refusing.decision).toBe(expected);
      // Only an ask changes, and only to a deny.
      if (attended.decision === 'ask') {
        expect(refusing).toEqual({
          decision: 'deny',
          reason: `${toolName} needs approval, and this run cannot wait for one`,
        });
      } else {
        expect(refusing).toEqual(attended);
      }
    },
  );

  test('still denies a call no attached machine can be named for', async () => {
    const hook = createAttachedCodeEnvironmentPolicyHook(
      new Set(['attached-agent']),
      new Map(),
      undefined,
      false,
    );

    await expect(hook({ toolName: 'bash_tool' } as never, signal)).resolves.toMatchObject({
      decision: 'deny',
      reason: 'bash_tool could not be attributed to an attached code environment',
    });
  });
});

for (const placement of ['lazySubagentConfigs', 'subagentGraphMemberMetadata'] as const) {
  test.each(['dontAsk', 'bypass'] as const)(
    `${placement} BYOM hooks cannot predict review of statically denied tools under %s`,
    (mode) => {
      const graph = {
        id: 'root',
        tools: ['read_file'],
        [placement]: [
          {
            id: 'attached-member',
            codeExecutionContext: { environmentType: 'attached' },
            skillAuthoringAvailable: true,
          },
        ],
      };
      const ids = collectAttachedCodeEnvironmentAgentIds([graph]);
      const settings = collectAttachedCodeEnvironmentPolicySettings([graph]);
      const hooks = buildAttachedCodeEnvironmentAdmissionHooks(ids, settings);
      expect(hooks.every((h) => h.toolNames?.length)).toBe(true);
      const denied = {
        enabled: true,
        mode,
        allow: ['read_file'],
        ...(mode === 'bypass'
          ? {
              deny: [
                'write_file',
                'edit_file',
                'create_file',
                'bash_tool',
                'execute_code',
                'run_tools_with_bash',
                'run_tools_with_code',
                'compile_check',
              ],
            }
          : {}),
      };
      expect(
        canAgentGraphPause({ policy: denied, agents: [graph], resolvedProgrammaticHooks: hooks }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy: { enabled: true, mode: 'dontAsk', allow: ['read_file', 'bash_tool'] },
          agents: [graph],
          resolvedProgrammaticHooks: hooks,
        }),
      ).toBe(true);
      expect(
        canAgentGraphPause({
          policy: {
            enabled: true,
            mode: 'dontAsk',
            allow: ['read_file', 'bash_tool'],
            deny: ['bash_tool'],
          },
          agents: [graph],
          resolvedProgrammaticHooks: hooks,
        }),
      ).toBe(false);
      expect(
        canAgentGraphPause({
          policy: { enabled: true, mode: 'dontAsk', allow: ['read_file', 'create_file'] },
          agents: [graph],
          resolvedProgrammaticHooks: hooks,
        }),
      ).toBe(true);
      expect(
        canAgentGraphPause({
          policy: { enabled: true, mode: 'bypass', deny: ['*'] },
          agents: [graph],
          resolvedProgrammaticHooks: hooks,
        }),
      ).toBe(false);
    },
  );
}

describe('approval mode without attached targets', () => {
  const restrictedSettings: AttachedCodeEnvironmentPolicySettings = {
    configSchema: { permissions: { fileWrite: { allowed: ['ask'], default: 'ask' } } },
  };
  const attachedContext = (settings: AttachedCodeEnvironmentPolicySettings) => ({
    environmentType: 'attached',
    codeEnvironmentConfigSchema: settings.configSchema,
    codeEnvironmentSettings: settings.settings,
  });

  test.each(['ask', 'acceptEdits', 'fullAccess'] as const)(
    'accepts a remembered %s mode for a turn that has nothing attached, resolving it to ask',
    (requested) => {
      const policies = collectAttachedCodeApprovalPolicies([
        { id: 'terra', codeExecutionContext: { environmentType: 'managed' } },
      ]);
      expect(policies).toEqual([]);
      expect(resolveAttachedCodeApprovalMode(requested, policies)).toBe('ask');
    },
  );

  test('still rejects values that are not approval modes and treats an absent mode as none', () => {
    for (const requested of ['unrestricted', 'FULLACCESS', 1, {}]) {
      expect(() => resolveAttachedCodeApprovalMode(requested, [])).toThrow('not permitted');
    }
    expect(resolveAttachedCodeApprovalMode(undefined, [])).toBeUndefined();
    expect(resolveAttachedCodeApprovalMode(null, [])).toBeUndefined();
  });

  test('keeps strict validation once any attached target exists', () => {
    const unconfigured: AttachedCodeEnvironmentPolicySettings[] = [{}];
    expect(resolveAttachedCodeApprovalMode('ask', unconfigured)).toBe('ask');
    expect(() => resolveAttachedCodeApprovalMode('acceptEdits', unconfigured)).toThrow(
      'not permitted',
    );
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', unconfigured)).toThrow(
      'not permitted',
    );
  });

  test('validates against a subagent machine when the parent runs without a workspace', () => {
    type PolicyAgent = Parameters<typeof collectAttachedCodeApprovalPolicies>[0][number];
    const parent = (child: PolicyAgent) =>
      collectAttachedCodeApprovalPolicies([{ id: 'parent', lazySubagentConfigs: [child] }]);
    const restricted = parent({
      id: 'child',
      codeExecutionContext: attachedContext(restrictedSettings),
    });
    expect(restricted).toHaveLength(1);
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', restricted)).toThrow(
      'not permitted',
    );
    const permissive = parent({
      id: 'child',
      codeExecutionContext: attachedContext(fullAccessSettings),
    });
    expect(resolveAttachedCodeApprovalMode('fullAccess', permissive)).toBe('fullAccess');
    const routable = parent({
      id: 'child',
      codeExecutionContext: { environmentType: 'managed' },
      codeExecutionChoices: [attachedContext(restrictedSettings)],
    });
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', routable)).toThrow('not permitted');
    const graphMember = collectAttachedCodeApprovalPolicies([
      {
        id: 'parent',
        subagentGraphConfigs: [
          {
            memberConfigs: [
              { id: 'member', codeExecutionContext: attachedContext(restrictedSettings) },
            ],
          },
        ],
      },
    ]);
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', graphMember)).toThrow(
      'not permitted',
    );
  });

  test('leaves the approvals-disabled contract unchanged', () => {
    expect(() => resolveAttachedCodeApprovalMode('fullAccess', [], false)).toThrow('not permitted');
    expect(
      resolvePersistedCodeApprovalMode({ requested: 'ask', policies: [], approvalsEnabled: false }),
    ).toBeUndefined();
    expect(getCodeApprovalPreservedFields([], false)).toEqual([]);
  });

  test('accepts an interactive choice only when the attached policies still permit it', () => {
    expect(
      resolveInteractiveResumeApprovalMode({
        requested: 'fullAccess',
        policies: [fullAccessSettings],
      }),
    ).toBe('fullAccess');
    expect(
      resolveInteractiveResumeApprovalMode({
        requested: 'fullAccess',
        policies: [restrictedSettings],
      }),
    ).toBeUndefined();
    expect(
      resolveInteractiveResumeApprovalMode({ requested: 'fullAccess', policies: [] }),
    ).toBeUndefined();
    expect(
      resolveInteractiveResumeApprovalMode({
        requested: 'invalid',
        policies: [fullAccessSettings],
      }),
    ).toBeUndefined();
  });

  describe('interactive resume of a saved run', () => {
    let jobs: GenerationJobManagerClass;
    beforeEach(() => {
      jobs = new GenerationJobManagerClass();
      jobs.configure({
        jobStore: new InMemoryJobStore(),
        eventTransport: new InMemoryEventTransport(),
        isRedis: false,
      });
      jobs.initialize();
    });
    afterEach(async () => jobs.destroy());

    const delivery = {
      key: 'delivery-1',
      event: { id: 'event-1', type: 'review.submitted', occurredAt: 1000 },
    };

    /** Saves a paused job's metadata and reads it back as the resume route does. */
    const savedRun = async (metadata: Partial<GenerationJobMetadata>) => {
      await jobs.createJob('conversation', 'owner', 'conversation', {
        initialMetadata: { endpoint: 'agents', agent_id: 'agent', ...metadata },
      });
      const job = await jobs.getJob('conversation');
      if (!job) throw new Error('job was not saved');
      return job.metadata;
    };

    const resume = async (
      run: GenerationJobMetadata,
      persist = true,
      {
        requested = 'fullAccess',
        policy = fullAccessSettings,
      }: { requested?: unknown; policy?: AttachedCodeEnvironmentPolicySettings } = {},
    ): Promise<{ mode?: CodeApprovalMode; writes: unknown[][]; recorded?: CodeApprovalMode }> => {
      const body: { codeApprovalMode?: CodeApprovalMode } = { codeApprovalMode: 'ask' };
      const setConvoCodeApprovalMode = jest.fn().mockResolvedValue(undefined);
      await applyInteractiveResumeCodeApproval(
        {
          requested,
          body,
          agents: [
            {
              id: 'agent',
              codeExecutionContext: {
                environmentType: 'attached',
                codeEnvironmentConfigSchema: policy.configSchema,
                codeEnvironmentSettings: policy.settings,
              },
            },
          ],
          approvalsEnabled: true,
          run,
          persist,
          userId: 'owner',
          conversationId: 'conversation',
        },
        {
          setConvoCodeApprovalMode,
          recordRunCodeApprovalMode: (mode) =>
            jobs.updateMetadata('conversation', { codeApprovalMode: mode }),
          onPersistenceError: jest.fn(),
        },
      );
      return {
        mode: body.codeApprovalMode,
        writes: setConvoCodeApprovalMode.mock.calls,
        recorded: (await jobs.getJob('conversation'))?.metadata.codeApprovalMode,
      };
    };

    test('an approval that names no mode leaves the run and the conversation as they were', async () => {
      const run = await savedRun({ codeApprovalMode: 'ask' });
      for (const requested of [null, 'invalid']) {
        await expect(resume(run, true, { requested })).resolves.toEqual({
          mode: 'ask',
          writes: [],
          recorded: 'ask',
        });
      }
    });

    test('a machine that refuses the requested mode keeps the run on its own', async () => {
      const run = await savedRun({ codeApprovalMode: 'ask' });
      await expect(resume(run, true, { policy: restrictedSettings })).resolves.toEqual({
        mode: 'ask',
        writes: [],
        recorded: 'ask',
      });
    });

    test('an ordinary interactive run takes the owner choice and saves it', async () => {
      const run = await savedRun({});
      expect(isUnattendedRun(run)).toBe(false);
      await expect(resume(run)).resolves.toEqual({
        mode: 'fullAccess',
        writes: [['owner', 'conversation', 'fullAccess']],
        recorded: 'fullAccess',
      });
    });

    test('a temporary interactive run takes the owner choice without saving it', async () => {
      await expect(resume(await savedRun({}), false)).resolves.toEqual({
        mode: 'fullAccess',
        writes: [],
        recorded: 'fullAccess',
      });
    });

    test.each<[string, Partial<GenerationJobMetadata>]>([
      [
        'a subscription run without a schedule',
        { trigger: { subject: { kind: 'subscription', id: 'subscription-1' }, delivery } },
      ],
      [
        'a manual subscription run',
        {
          trigger: {
            subject: { kind: 'subscription', id: 'subscription-1' },
            delivery: {
              ...delivery,
              event: { ...delivery.event, type: MANUAL_SUBSCRIPTION_EVENT },
            },
          },
        },
      ],
      ['an API key run', { trigger: { subject: { kind: 'key', id: 'key-1' }, delivery } }],
      [
        'a turn reporting background work of a subscription run',
        {
          trigger: {
            subject: { kind: 'subscription', id: 'subscription-1' },
            delivery,
            origin: { agentId: 'agent', delivery },
          },
        },
      ],
      ['a server-made delivery with no subject', { trigger: { delivery } }],
      [
        'a scheduled run',
        {
          scheduleId: 'schedule-1',
          scheduledFor: '2026-08-17T12:00:00.000Z',
          trigger: { subject: { kind: 'schedule', id: 'schedule-1' }, delivery },
        },
      ],
      ['a legacy scheduled run saved before its trigger', { scheduleId: 'schedule-1' }],
      [
        'a legacy completion of a scheduled run',
        {
          scheduleMCPCompletion: {
            scheduleId: 'schedule-1',
            ownerId: 'owner',
            tenantId: null,
            agentId: 'agent',
            invocationMode: 'delegated',
          },
        },
      ],
      [
        'an event actor suspension',
        { agentEventSuspension: { version: 1, suspensionId: 'suspension-1', attempt: 0 } },
      ],
      ['an event actor delivery', { agentEventDeliveryKey: 'delivery-1' }],
      ['an event actor detached completion', { agentEventInvocationKey: 'invocation-1' }],
    ])('%s keeps the mode it started with', async (_name, metadata) => {
      const run = await savedRun({ ...metadata, codeApprovalMode: 'ask' });
      expect(isUnattendedRun(run)).toBe(true);
      await expect(resume(run)).resolves.toEqual({ mode: 'ask', writes: [], recorded: 'ask' });
    });
  });

  describe('persisted mode', () => {
    const permissive = [fullAccessSettings];
    const persist = (requested: unknown, policies: AttachedCodeEnvironmentPolicySettings[] = []) =>
      resolvePersistedCodeApprovalMode({ requested, policies });

    test('records nothing and keeps the stored mode through a turn with nothing attached', () => {
      for (const requested of ['ask', 'acceptEdits', 'fullAccess', undefined]) {
        expect(persist(requested)).toBeUndefined();
      }
      expect(getCodeApprovalPreservedFields([])).toEqual(['codeApprovalMode']);
      expect(() => persist('unrestricted')).toThrow('not permitted');
    });

    test('records exactly the validated mode once a target is attached', () => {
      expect(persist('acceptEdits', permissive)).toBe('acceptEdits');
      expect(persist(undefined, permissive)).toBeUndefined();
      expect(getCodeApprovalPreservedFields(permissive)).toEqual([]);
      expect(() => persist('fullAccess', [restrictedSettings])).toThrow('not permitted');
    });
  });
});
