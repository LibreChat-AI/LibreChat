import express from 'express';
import request from 'supertest';
import type { ParsedServerConfig } from '~/mcp/types';
import { createPluginServerGuard } from './guard';

const server: ParsedServerConfig = { type: 'streamable-http', url: 'https://docs.example.com' };

function setup(found: () => Promise<ParsedServerConfig | undefined>) {
  const getServerConfig = jest.fn(found);
  const app = express();
  app.use((req, _res, next) => {
    Object.assign(req, { user: { id: 'ann', role: 'ADMIN' } });
    next();
  });
  app.delete(
    '/servers/:serverName',
    createPluginServerGuard(() => ({ getServerConfig })),
    (_req, res) => void res.json({ message: 'deleted' }),
  );
  return { getServerConfig, remove: () => request(app).delete('/servers/kit-docs') };
}

describe('createPluginServerGuard', () => {
  it('refuses the server of a plugin, for an admin too', async () => {
    const { getServerConfig, remove } = setup(async () => ({ ...server, pluginId: 'p1' }));
    const { status, body } = await remove();
    expect([status, body.code]).toEqual([403, 'mcp_server_from_plugin']);
    expect(getServerConfig).toHaveBeenCalledWith('kit-docs', 'ann', undefined, 'ADMIN', {
      includeHidden: true,
    });
  });

  it.each([['another server', server] as const, ['an unknown one', undefined] as const])(
    'leaves %s to the route',
    async (_name, found) => {
      const { status } = await setup(async () => found).remove();
      expect(status).toBe(200);
    },
  );

  it('does not let the change through when the lookup fails', async () => {
    const { status } = await setup(async () => {
      throw new Error('down');
    }).remove();
    expect(status).toBe(500);
  });
});
