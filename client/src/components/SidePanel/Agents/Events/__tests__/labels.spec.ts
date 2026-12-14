import { eventErrorMessage } from '../labels';

const localize = (key: string, values?: Record<string, string | number>) =>
  values ? `${key}:${Object.values(values).join(',')}` : key;

const refused = (data: unknown) =>
  Object.assign(new Error('raw server text'), { isAxiosError: true, response: { data } });

describe('a refused request in words', () => {
  it('names where a token may not manage webhooks, and the permission it needs there', () => {
    expect(
      eventErrorMessage(
        refused({
          code: 'subscription_hooks',
          detail: { target: 'danny-avila/events-live-test', need: 'repository_hooks' },
        }),
        localize,
      ),
    ).toBe(
      'com_ui_events_error_hooks_need:danny-avila/events-live-test,com_ui_events_need_repository_hooks',
    );
    expect(
      eventErrorMessage(
        refused({ code: 'subscription_hooks', detail: { target: 'acme', need: 'admin:org_hook' } }),
        localize,
      ),
    ).toBe('com_ui_events_error_hooks_need:acme,com_ui_events_need_admin_org_hook');
  });

  it('names only the target where GitHub said nothing of what is missing', () => {
    expect(
      eventErrorMessage(
        refused({ code: 'subscription_hooks', detail: { target: 'octo/widgets' } }),
        localize,
      ),
    ).toBe('com_ui_events_error_hooks_target:octo/widgets');
  });

  it("never shows a detail it does not know, or the server's text", () => {
    for (const detail of [
      { target: '<script>', need: 'repository_hooks' },
      { target: 'octo/widgets', need: 'Resource not accessible by personal access token' },
      'raw text',
      undefined,
    ]) {
      const message = eventErrorMessage(refused({ code: 'subscription_hooks', detail }), localize);
      expect(message).not.toContain('raw');
      expect(message).not.toContain('<script>');
      expect(message).not.toContain('Resource not accessible');
    }
    expect(
      eventErrorMessage(
        refused({ code: 'subscription_hooks', detail: { target: 'octo/widgets', need: 'nope' } }),
        localize,
      ),
    ).toBe('com_ui_events_error_hooks_target:octo/widgets');
    expect(eventErrorMessage(refused({ code: 'subscription_hooks' }), localize)).toBe(
      'com_ui_events_error_hooks',
    );
    expect(eventErrorMessage(refused({ code: 'connection_not_found' }), localize)).toBe(
      'com_ui_events_error_connection',
    );
  });
});
