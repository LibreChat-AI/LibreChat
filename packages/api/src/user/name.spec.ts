import type { Response } from 'express';
import { createDisplayNameHandler } from './name';

const saved = jest.fn();
const handler = createDisplayNameHandler(saved);
const res = { sendStatus: jest.fn(), json: jest.fn() };
const response = res as unknown as Response;
const enabled = { nameChange: { enabled: true } };
const user = { id: 'self' };

beforeEach(() => jest.clearAllMocks());

it.each([undefined, {}, { nameChange: { enabled: false } }])(
  'denies disabled deployments',
  async (config) => {
    await handler({ config, user, body: { name: 'New' } }, response);
    expect(res.sendStatus).toHaveBeenCalledWith(403);
    expect(saved).not.toHaveBeenCalled();
  },
);

it.each(['   ', 'x'.repeat(81), {}, 42, '<script>', 'a\nb', 'a\u202Eb'])(
  'rejects invalid input',
  async (name) => {
    await handler({ config: enabled, user, body: { name } }, response);
    expect(res.sendStatus).toHaveBeenCalledWith(400);
    expect(saved).not.toHaveBeenCalled();
  },
);

it('saves the trimmed Unicode name only for the authenticated account', async () => {
  saved.mockResolvedValueOnce({});
  const body = { id: 'other', name: '  Zoë 李  ' };
  await handler({ config: enabled, user, body }, response);
  expect(saved).toHaveBeenCalledWith(
    'self',
    { name: 'Zoë 李', nameUserSet: true },
    {},
    { preserveExpiresAt: true },
  );
  expect(res.json).toHaveBeenCalledWith({ name: 'Zoë 李' });
});

it('requires authentication', async () => {
  await handler({ config: enabled, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(401);
  expect(saved).not.toHaveBeenCalled();
});

it('reports an account removed before the write', async () => {
  saved.mockResolvedValueOnce(null);
  await handler({ config: enabled, user, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(404);
});

it('reports a failed write without returning its diagnostics', async () => {
  saved.mockRejectedValueOnce(new Error('private database diagnostic'));
  await handler({ config: enabled, user, body: { name: 'New' } }, response);
  expect(res.sendStatus).toHaveBeenCalledWith(500);
  expect(res.json).not.toHaveBeenCalled();
});
