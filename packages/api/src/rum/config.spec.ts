import { RUM_WITHHOLD_MESSAGE_BODIES_HEADER } from 'librechat-data-provider';
import { createRumWithholdHeader, stampRequestRumWithholdHeader } from './config';

function makeRes() {
  const headers: Record<string, string> = {};
  return {
    headers,
    setHeader(name: string, value: string) {
      headers[name] = value;
    },
  };
}

describe('createRumWithholdHeader', () => {
  it('follows live base-config reloads and omits the header when the effective policy is unknown', () => {
    const env = { RUM_ENABLED: 'true', RUM_ADVANCED_NETWORK_CAPTURE: 'true' };
    let currentBase:
      | { filters?: { messages?: { pii?: { action?: 'redact' | 'audit' } } } }
      | undefined = {};

    const rumWithhold = createRumWithholdHeader(() => currentBase, env);
    const runMark = () => {
      const res = makeRes();
      const next = jest.fn();
      rumWithhold.mark({} as never, res as never, next);
      expect(next).toHaveBeenCalledTimes(1);
      return res.headers[RUM_WITHHOLD_MESSAGE_BODIES_HEADER];
    };

    // Steady state with redaction off stamps 0.
    expect(runMark()).toBe('0');

    // Pending base-config invalidation (undefined) omits the header instead of stamping stale 0.
    currentBase = undefined;
    expect(runMark()).toBeUndefined();
    const resDuringReload = makeRes();
    stampRequestRumWithholdHeader(
      { config: {}, app: { locals: { rumWithhold } } },
      resDuringReload,
    );
    expect(resDuringReload.headers[RUM_WITHHOLD_MESSAGE_BODIES_HEADER]).toBeUndefined();

    // Hot-reload enabling redaction immediately stamps 1 on routes without configMiddleware.
    currentBase = { filters: { messages: { pii: { action: 'redact' } } } };
    expect(runMark()).toBe('1');

    // A stale request config cannot overwrite the live base config's 1 with 0.
    const resStaleReq = makeRes();
    stampRequestRumWithholdHeader({ config: {}, app: { locals: { rumWithhold } } }, resStaleReq);
    expect(resStaleReq.headers[RUM_WITHHOLD_MESSAGE_BODIES_HEADER]).toBe('1');

    // Hot-reload disabling redaction resumes stamping 0 once both agree.
    currentBase = { filters: { messages: { pii: { action: 'audit' } } } };
    expect(runMark()).toBe('0');

    // Disabling RUM while enabling redaction still stamps 1 for already-open browser sessions.
    currentBase = {
      config: { telemetry: { rum: { enabled: false } } },
      filters: { messages: { pii: { action: 'redact' } } },
    } as typeof currentBase;
    expect(runMark()).toBe('1');
    const resRumDisabled = makeRes();
    stampRequestRumWithholdHeader(
      { config: currentBase, app: { locals: { rumWithhold } } },
      resRumDisabled,
    );
    expect(resRumDisabled.headers[RUM_WITHHOLD_MESSAGE_BODIES_HEADER]).toBe('1');
  });

  it('stamps nothing when RUM and redaction are disabled or reader is omitted', () => {
    const rumWithhold = createRumWithholdHeader(() => ({}), {});
    const res = makeRes();
    rumWithhold.mark({} as never, res as never, jest.fn());
    expect(res.headers).toEqual({});

    const noReader = createRumWithholdHeader(undefined, {
      RUM_ENABLED: 'true',
      RUM_ADVANCED_NETWORK_CAPTURE: 'true',
    });
    const resNoReader = makeRes();
    noReader.mark({} as never, resNoReader as never, jest.fn());
    expect(resNoReader.headers).toEqual({});
  });
});
