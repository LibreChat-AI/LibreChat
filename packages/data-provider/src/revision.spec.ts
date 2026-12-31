import {
  onAppRevision,
  parseAppRevision,
  reportAppRevision,
  parseRumWithholdHeader,
  onRumWithholdMessageBodies,
  reportRumWithholdMessageBodies,
} from './revision';

describe('parseAppRevision', () => {
  it('reads the app files and, where present, the settings', () => {
    expect(parseAppRevision('aa')).toEqual({ app: 'aa' });
    expect(parseAppRevision('aa.bb')).toEqual({ app: 'aa', settings: 'bb' });
  });

  it('reads nothing from a reply without a code', () => {
    for (const value of [undefined, null, '', '.bb', 4]) {
      expect(parseAppRevision(value)).toBeNull();
    }
  });
});

describe('onAppRevision', () => {
  it('hands every code on until it is unsubscribed', () => {
    const listener = jest.fn();
    const stop = onAppRevision(listener);
    reportAppRevision('aa.bb');
    reportAppRevision('aa.bb', true);
    reportAppRevision(undefined);
    stop();
    reportAppRevision('cc');
    expect(listener.mock.calls).toEqual([
      [{ app: 'aa', settings: 'bb' }],
      [{ app: 'aa', settings: 'bb', applied: true }],
    ]);
  });
});

describe('onRumWithholdMessageBodies', () => {
  it('parses only 0 and 1 and notifies listeners until unsubscribed', () => {
    expect(parseRumWithholdHeader('1')).toBe(true);
    expect(parseRumWithholdHeader('0')).toBe(false);
    for (const value of [undefined, null, '', 'true', 1]) {
      expect(parseRumWithholdHeader(value)).toBeNull();
    }

    const listener = jest.fn();
    const stop = onRumWithholdMessageBodies(listener);
    reportRumWithholdMessageBodies('1', 'rev1');
    reportRumWithholdMessageBodies('0');
    reportRumWithholdMessageBodies('invalid');
    stop();
    reportRumWithholdMessageBodies('1');
    expect(listener.mock.calls).toEqual([
      [true, 'rev1'],
      [false, undefined],
    ]);
  });
});
