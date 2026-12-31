import { ContentTypes, ErrorTypes } from 'librechat-data-provider';
import { BackgroundSignInRequiredError } from '~/auth/background/errors';
import { completedOutcome } from '~/schedules/outcome';
import { runSettings, RUN_DEFAULTS } from './settings';
import { A2ARunError } from '~/agents/a2a/errors';
import { runReason } from './subject';

describe('runSettings', () => {
  it('uses each default where the deployment sets none', () => {
    expect(runSettings(undefined)).toEqual(RUN_DEFAULTS);
    expect(runSettings({ enabled: true })).toEqual(RUN_DEFAULTS);
  });

  it('reads what the deployment sets, in minutes for the stale age', () => {
    expect(
      runSettings({
        runs: {
          perHour: 5,
          maxPerHour: 50,
          failures: 0,
          staleMinutes: 10,
          sweepBatch: 200,
          listed: 50,
        },
        conditions: { maxRules: 7 },
      }),
    ).toEqual({
      perHour: 5,
      maxPerHour: 50,
      failures: 0,
      staleMs: 600_000,
      sweepBatch: 200,
      listed: 50,
      rules: 7,
      activity: 20,
    });
  });

  it('lets a subscription hold twenty conditions where the deployment sets no number', () => {
    expect(runSettings({ runs: { perHour: 5 } }).rules).toBe(20);
    expect(RUN_DEFAULTS.rules).toBe(20);
  });

  it('lets a request for history ask for twenty runs where the deployment sets no number', () => {
    expect(runSettings({ runs: { perHour: 5 } }).listed).toBe(20);
    expect(RUN_DEFAULTS.listed).toBe(20);
  });

  it('holds the default hourly runs to the ceiling', () => {
    expect(runSettings({ runs: { maxPerHour: 3 } })).toMatchObject({ perHour: 3, maxPerHour: 3 });
  });
});

describe('runReason', () => {
  it('keeps a stable code for each fixed way the chat route ends a turn', () => {
    const reasons = [
      completedOutcome({ stopped: true }),
      completedOutcome({ preempted: true }),
      completedOutcome({ stepLimit: true }),
      completedOutcome({ content: [{ type: 'error' } as never] }),
    ].map((outcome) => runReason(outcome.error));
    expect(reasons).toEqual(['stopped', 'preempted', 'step_limit', 'error_response']);
    expect(runReason('Request aborted during initialization')).toBe('initialization_aborted');
    expect(runReason('no_access')).toBe('rbac_denied');
    expect(runReason(new BackgroundSignInRequiredError('missing').message)).toBe(
      'background_sign_in_required',
    );
  });

  it('reduces any other text to a generic code, and no text to none', () => {
    expect(runReason('provider said: SECRET-MARKER')).toBe('run_failed');
    expect(runReason(undefined)).toBeUndefined();
    expect(runReason('')).toBeUndefined();
  });

  it('keeps the A2A error code from both error parts and thrown A2A errors', () => {
    const fromPart = completedOutcome({
      content: [
        { type: ContentTypes.ERROR, error: JSON.stringify({ type: ErrorTypes.A2A_TOO_LARGE }) },
      ],
    });
    expect(runReason(fromPart.error)).toBe(ErrorTypes.A2A_TOO_LARGE);
    expect(runReason(new A2ARunError(ErrorTypes.A2A_UNAVAILABLE).message)).toBe(
      ErrorTypes.A2A_UNAVAILABLE,
    );
  });
});
