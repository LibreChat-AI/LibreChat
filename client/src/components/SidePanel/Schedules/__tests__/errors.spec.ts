import { readScheduleMCPOutcomes } from 'librechat-data-provider';
import {
  scheduleMCPErrorMessage,
  scheduleMCPErrorOutcomes,
  scheduleMCPCardOutcomes,
  scheduleMCPRecoveryOutcomes,
  scheduleMCPStatusLabel,
  recoveryOf,
  isServerBack,
  scheduleDisabledMCPLabel,
} from '../errors';

it('shows localized recovery reasons and exact server names', () => {
  const error = Object.assign(new Error('private transport details'), {
    response: {
      data: {
        mcp: [
          { server: 'Notion', status: 'mcp_reauth_required' },
          { server: 'ClickHouse', status: 'ready' },
        ],
      },
    },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe('Notion: com_ui_schedule_mcp_reauth');
  expect(scheduleMCPErrorOutcomes(error)).toEqual([
    { server: 'Notion', status: 'mcp_reauth_required' },
    { server: 'ClickHouse', status: 'ready' },
  ]);
});

it('drops an immediate MCP failure after polling reports a newer run', () => {
  const immediate = {
    lastRunKey: '2026-09-09T12:00:00.000Z:error',
    outcomes: [{ server: 'Notion', status: 'mcp_unavailable' as const }],
  };
  const prior = {
    enabled: true,
    lastRun: { firedAt: '2026-09-09T12:00:00.000Z', status: 'error' as const },
  };
  const recovered = {
    enabled: true,
    lastRun: { firedAt: '2026-09-09T13:00:00.000Z', status: 'success' as const },
  };

  expect(scheduleMCPCardOutcomes(prior, immediate)).toEqual(immediate.outcomes);
  expect(scheduleMCPCardOutcomes(recovered, immediate)).toEqual([]);
});

it('preserves descendant owners from immediate admission errors', () => {
  const error = Object.assign(new Error('missing tool'), {
    response: {
      data: {
        mcp: [
          {
            server: 'Notion',
            agentId: 'research-agent',
            status: 'mcp_configuration_missing',
          },
        ],
      },
    },
  });

  expect(scheduleMCPErrorOutcomes(error)).toEqual([
    {
      server: 'Notion',
      agentId: 'research-agent',
      status: 'mcp_configuration_missing',
    },
  ]);
});

it('ignores unrelated and malformed server errors', () => {
  expect(
    scheduleMCPErrorMessage(new Error('private transport details'), (key) => key),
  ).toBeUndefined();
  expect(readScheduleMCPOutcomes('mcp_reauth_required: [malformed')).toEqual([]);
});

it('preserves the permanent unattended-auth failure across API errors and saved runs', () => {
  const outcomes = [
    {
      server: 'Company Graph',
      status: 'mcp_configuration_missing' as const,
      detail: 'unattended_auth_required' as const,
    },
  ];
  const error = Object.assign(new Error('Internal OBO credentials'), {
    response: { status: 400, data: { code: 'mcp_configuration_missing', mcp: outcomes } },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe(
    'Company Graph: com_ui_schedule_mcp_background_sign_in',
  );
  expect(scheduleMCPErrorOutcomes(error)).toEqual(outcomes);
  expect(
    scheduleMCPRecoveryOutcomes({
      enabled: false,
      disabledReason: 'mcp_configuration_missing',
      lastRun: {
        status: 'error',
        firedAt: new Date().toISOString(),
        error:
          'mcp_configuration_missing: [{"server":"Company Graph","status":"mcp_configuration_missing","detail":"unattended_auth_required"}]',
      },
    }),
  ).toEqual(outcomes);
  expect(outcomes.map(recoveryOf).every((step) => step == null)).toBe(true);
  expect(scheduleDisabledMCPLabel('mcp_configuration_missing', outcomes)).toBe(
    'com_ui_schedule_disabled_mcp_unattended_auth',
  );
  expect(
    scheduleDisabledMCPLabel('mcp_configuration_missing', [
      { server: 'Graph', status: 'mcp_configuration_missing' },
    ]),
  ).toBeUndefined();
});

it('explains transient MCP infrastructure failures without server outcomes', () => {
  const error = Object.assign(new Error('private infrastructure details'), {
    response: { status: 503, data: { code: 'mcp_unavailable' } },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe('com_ui_schedule_mcp_unavailable');
});

it('says where to sign in when a run started by hand needs it', () => {
  const error = Object.assign(new Error('Run skipped'), {
    response: { status: 409, data: { skipped: 'sign_in_required' } },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe('com_ui_schedule_sign_in_required');
});

it('explains administrator-revoked MCP permission', () => {
  const error = Object.assign(new Error('permission denied'), {
    response: {
      status: 400,
      data: { mcp: [{ server: 'Notion', status: 'mcp_permission_denied' }] },
    },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe(
    'Notion: com_ui_schedule_mcp_permission',
  );
});

it('restores saved per-server failure outcomes on the schedule card', () => {
  const outcomes = [
    { server: 'Notion', agentId: 'research-agent', status: 'mcp_reauth_required' as const },
  ];
  const lastRun = {
    status: 'error' as const,
    firedAt: new Date().toISOString(),
    error: 'mcp_reauth_required: [legacy malformed payload',
    mcp: outcomes,
  };
  expect(
    scheduleMCPRecoveryOutcomes({
      enabled: false,
      disabledReason: 'mcp_reauth_required',
      lastRun,
    }),
  ).toEqual(outcomes);
  expect(
    scheduleMCPRecoveryOutcomes({
      enabled: false,
      disabledReason: 'permission_revoked',
      lastRun,
    }),
  ).toEqual([]);
  expect(scheduleMCPRecoveryOutcomes({ enabled: true, lastRun })).toEqual([]);
});

it('does not label unrelated schedule 503 responses as MCP failures', () => {
  const error = Object.assign(new Error('scheduler unavailable'), {
    response: { status: 503, data: { code: 'SCHEDULES_UNAVAILABLE' } },
  });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBeUndefined();
});

it('does not offer agent reconnection for permission-only recovery', () => {
  expect(recoveryOf({ server: 'Notion', status: 'mcp_permission_denied' }) != null).toBe(false);
  expect(recoveryOf({ server: 'Notion', status: 'mcp_reauth_required' }) != null).toBe(true);
});

it('sends the owner to the authorization dialog, not the agent, for a missing or stale grant', () => {
  for (const reason of [
    'consent_missing',
    'consent_expired',
    'consent_revoked',
    'binding_mismatch',
  ] as const) {
    const outcome = { server: 'warehouse', status: 'mcp_reauth_required' as const, reason };
    const error = Object.assign(new Error('refused'), { response: { data: { mcp: [outcome] } } });
    expect(scheduleMCPErrorMessage(error, (key) => key)).toBe(
      'warehouse: com_ui_schedule_mcp_authorization',
    );
    expect(recoveryOf(outcome) != null).toBe(false);
  }
  const reconnect = {
    server: 'warehouse',
    status: 'mcp_reauth_required' as const,
    reason: 'credential_rejected' as const,
  };
  const error = Object.assign(new Error('refused'), { response: { data: { mcp: [reconnect] } } });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe(
    'warehouse: com_ui_schedule_mcp_reauth',
  );
  expect(recoveryOf(reconnect) != null).toBe(true);
  expect(recoveryOf({ server: 'warehouse', status: 'mcp_reauth_required' }) != null).toBe(true);
});

it('shows what the last run of a schedule that is on went without, and nothing else', () => {
  const lastRun = {
    status: 'success' as const,
    firedAt: '2026-09-09T12:00:00.000Z',
    mcp: [
      { server: 'Notion', status: 'mcp_reauth_required' as const, skipped: true as const },
      { server: 'Linear', status: 'ready' as const },
    ],
  };
  expect(scheduleMCPRecoveryOutcomes({ enabled: true, lastRun })).toEqual([
    { server: 'Notion', status: 'mcp_reauth_required', skipped: true },
  ]);
  // A server that was ready is nothing to tell the owner about, and neither is a failure
  // a schedule that is still on has moved past.
  expect(
    scheduleMCPRecoveryOutcomes({
      enabled: true,
      lastRun: { ...lastRun, mcp: [{ server: 'Notion', status: 'mcp_reauth_required' as const }] },
    }),
  ).toEqual([]);
  expect(scheduleMCPRecoveryOutcomes({ enabled: true })).toEqual([]);
});

it('says why a run went without a server, without telling the owner to enable anything', () => {
  for (const [status, key] of [
    ['mcp_reauth_required', 'com_ui_schedule_mcp_skipped_reauth'],
    ['mcp_configuration_missing', 'com_ui_schedule_mcp_skipped_configuration'],
    ['mcp_permission_denied', 'com_ui_schedule_mcp_skipped_permission'],
    ['mcp_unavailable', 'com_ui_schedule_mcp_skipped_unavailable'],
  ] as const) {
    expect(scheduleMCPStatusLabel({ server: 'Notion', status, skipped: true })).toBe(key);
    expect(scheduleMCPStatusLabel({ server: 'Notion', status })).not.toBe(key);
  }
});

it('keeps the specific way out for a server a run went without', () => {
  const unauthorized = {
    server: 'Notion',
    status: 'mcp_reauth_required' as const,
    reason: 'consent_revoked' as const,
    recovery: 'authorize' as const,
    skipped: true as const,
  };
  // Reconnecting the server would not renew the schedule's grant.
  expect(scheduleMCPStatusLabel(unauthorized)).toBe('com_ui_schedule_mcp_authorization');
  expect(recoveryOf(unauthorized) != null).toBe(false);

  const unattended = {
    server: 'Vault',
    status: 'mcp_configuration_missing' as const,
    reason: 'provider_missing' as const,
    skipped: true as const,
  };
  expect(scheduleMCPStatusLabel(unattended)).toBe('com_ui_schedule_mcp_background_sign_in');
  // A server that takes the user's token as its bearer is refused with or without a sign-in.
  expect(scheduleMCPStatusLabel({ ...unattended, recovery: 'configure' })).toBe(
    'com_ui_schedule_mcp_unattended_auth',
  );
  expect(recoveryOf(unattended) != null).toBe(false);

  // A plain sign-in is the owner's to fix from the agent.
  const signedOut = {
    server: 'Linear',
    status: 'mcp_reauth_required' as const,
    skipped: true as const,
  };
  expect(scheduleMCPStatusLabel(signedOut)).toBe('com_ui_schedule_mcp_skipped_reauth');
  expect(recoveryOf(signedOut) != null).toBe(true);
});

it('counts a server that was down as back only once it answers', () => {
  const down = { server: 'ClickStack', status: 'mcp_unavailable', skipped: true } as const;
  const signIn = { server: 'Notion', status: 'mcp_reauth_required', skipped: true } as const;
  expect(isServerBack(down, undefined)).toBe(false);
  expect(isServerBack(down, { state: 'authorized', canUse: true })).toBe(false);
  expect(isServerBack(down, { state: 'on_demand', canUse: true })).toBe(false);
  expect(isServerBack(down, { state: 'connected', canUse: true })).toBe(true);
  expect(isServerBack(signIn, { state: 'needs_authorization', canUse: false })).toBe(false);
  expect(isServerBack(signIn, { state: 'authorized', canUse: true })).toBe(true);
  const setUp = { server: 'notes', status: 'mcp_configuration_missing' as const };
  const idle = (authorizationState?: 'not_required') => ({
    state: 'unknown' as const,
    canUse: false,
    observation: {
      requiresOAuth: false,
      connectionState: 'disconnected' as const,
      configurationState: 'configured' as const,
      authorizationState,
    },
  });
  expect(isServerBack(setUp, { state: 'unknown', canUse: false })).toBe(false);
  expect(isServerBack(setUp, idle())).toBe(false);
  expect(isServerBack(setUp, idle('not_required'))).toBe(true);
  expect(isServerBack(signIn, idle('not_required'))).toBe(false);
  // The schedule itself lacks the authorization, whatever the server's connection says.
  expect(
    isServerBack({ ...signIn, reason: 'consent_expired' }, { state: 'connected', canUse: true }),
  ).toBe(false);
});

it('sends the owner to the background sign-in, not to the server, when that is missing', () => {
  const outcome = {
    server: 'files',
    status: 'mcp_reauth_required' as const,
    signedOut: true as const,
  };
  expect(scheduleMCPStatusLabel(outcome)).toBe('com_ui_schedule_mcp_signed_out');
  expect(recoveryOf(outcome)).toBeUndefined();
});

it.each([
  ['start_after_end', 'com_ui_schedule_start_after_end'],
  ['max_runs_used', 'com_ui_schedule_max_runs_used'],
])('says what is wrong with the timing for %s', (code, label) => {
  const error = Object.assign(new Error('refused'), { response: { status: 400, data: { code } } });
  expect(scheduleMCPErrorMessage(error, (key) => key)).toBe(label);
});
