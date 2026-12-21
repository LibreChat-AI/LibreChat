import { FileSources } from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { UpdatedAgent } from './updates';
import { createAgentUpdateHandler } from './updates';
import { sanitizeAzureAgent } from '../cdn/response';

jest.mock('./access', () => ({
  getRequestAgentAuthorization: jest.fn(() => ({ agent: { id: 'agent-1' } })),
}));

it('filters a stored Azure avatar from an agent update response without changing the saved value', async () => {
  const path = 'https://account.blob.core.windows.net/files/images/owner/avatar.png';
  const saved = {
    id: 'agent-1',
    version: 2,
    avatar: { source: FileSources.azure_blob, filepath: `${path}?sv=1&sig=placeholder` },
  };
  const updateAgent = jest.fn(async () => ({ ok: true as const, value: saved as UpdatedAgent }));
  const json = jest.fn();
  const req = { params: { id: 'agent-1' }, body: { name: 'Renamed' } } as unknown as Request;
  const res = { json } as unknown as Response;
  await createAgentUpdateHandler({ updateAgent, sanitizeAgent: sanitizeAzureAgent })(req, res);
  expect(json).toHaveBeenCalledWith({ ...saved, avatar: { ...saved.avatar, filepath: path } });
  expect(saved.avatar.filepath).toContain('sig=');
});
