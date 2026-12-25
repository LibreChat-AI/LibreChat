import { LastingConditions } from './conditions';

test('writes a lasting condition when it starts and once when it is over', () => {
  const log = { info: jest.fn(), warn: jest.fn(), error: jest.fn() };
  const conditions = new LastingConditions(log);
  for (let message = 0; message < 3; message++)
    conditions.holds('status_unavailable', 'A1', 'T1', 'missing_scope');
  conditions.over('status_unavailable', 'A1', 'T1');
  conditions.over('status_unavailable', 'A1', 'T1');
  expect(log.warn.mock.calls).toEqual([
    ['status_unavailable', { app: 'A1', reason: 'missing_scope' }],
  ]);
  expect(log.info.mock.calls).toEqual([['status_unavailable_over', { app: 'A1' }]]);
});
