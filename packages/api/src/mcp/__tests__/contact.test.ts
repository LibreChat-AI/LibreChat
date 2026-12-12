import { ResourceType } from 'librechat-data-provider';
import type { MCPOwnerContactDeps } from '~/mcp/contact';
import type { ParsedServerConfig } from '~/mcp/types';
import {
  listMCPServers,
  attachMCPServerOwnerContacts,
  resolveMCPServerOwnerContacts,
} from '~/mcp/contact';

type ServerContactConfig = Pick<ParsedServerConfig, 'dbId' | 'author' | 'support_contact'>;

const createDeps = (
  overrides: Partial<MCPOwnerContactDeps> = {},
): jest.Mocked<MCPOwnerContactDeps> =>
  ({
    enabled: true,
    getFirstOwnerIdsByResource: jest.fn().mockResolvedValue(new Map()),
    findOwnerContactUsers: jest.fn().mockResolvedValue([]),
    logger: { warn: jest.fn() },
    ...overrides,
  }) as jest.Mocked<MCPOwnerContactDeps>;

const server = (values: Partial<ServerContactConfig> = {}): ServerContactConfig => ({
  dbId: 'resource-1',
  author: 'author-1',
  ...values,
});

describe('resolveMCPServerOwnerContacts', () => {
  it('runs no lookup when MCP server contacts are disabled', async () => {
    const deps = createDeps({ enabled: false });

    const result = await resolveMCPServerOwnerContacts({ server: server() }, deps);

    expect(result).toEqual(new Map());
    expect(deps.getFirstOwnerIdsByResource).not.toHaveBeenCalled();
    expect(deps.findOwnerContactUsers).not.toHaveBeenCalled();
  });

  it('skips explicit contacts and operator-managed servers', async () => {
    const deps = createDeps();

    const result = await resolveMCPServerOwnerContacts(
      {
        explicit: server({ support_contact: { email: 'support@example.com' } }),
        yaml: server({ dbId: undefined, author: undefined }),
      },
      deps,
    );

    expect(result).toEqual(new Map());
    expect(deps.getFirstOwnerIdsByResource).not.toHaveBeenCalled();
    expect(deps.findOwnerContactUsers).not.toHaveBeenCalled();
  });

  it('uses the first ACL owner and batches owner lookups', async () => {
    const deps = createDeps({
      getFirstOwnerIdsByResource: jest.fn().mockResolvedValue(
        new Map([
          ['resource-1', 'owner-1'],
          ['resource-2', 'owner-2'],
          ['resource-3', 'owner-1'],
        ]),
      ),
      findOwnerContactUsers: jest.fn().mockResolvedValue([
        { _id: 'owner-1', name: 'First Owner' },
        { _id: 'owner-2', username: 'Second Owner' },
      ]),
    });

    const result = await resolveMCPServerOwnerContacts(
      {
        first: server(),
        second: server({ dbId: 'resource-2', author: 'author-2' }),
        third: server({ dbId: 'resource-3', author: 'author-3' }),
      },
      deps,
    );

    expect(deps.getFirstOwnerIdsByResource).toHaveBeenCalledWith(ResourceType.MCPSERVER, [
      'resource-1',
      'resource-2',
      'resource-3',
    ]);
    expect(deps.findOwnerContactUsers).toHaveBeenCalledTimes(1);
    expect(deps.findOwnerContactUsers).toHaveBeenCalledWith(['owner-1', 'owner-2']);
    expect(result).toEqual(
      new Map([
        ['first', { name: 'First Owner' }],
        ['second', { name: 'Second Owner' }],
        ['third', { name: 'First Owner' }],
      ]),
    );
  });

  it('falls back to the stored author when no ACL owner exists', async () => {
    const deps = createDeps({
      findOwnerContactUsers: jest
        .fn()
        .mockResolvedValue([{ _id: 'author-1', name: 'Legacy Owner' }]),
    });

    const result = await resolveMCPServerOwnerContacts({ legacy: server() }, deps);

    expect(result.get('legacy')).toEqual({ name: 'Legacy Owner' });
  });

  it('does not expose email-shaped owner display values', async () => {
    const deps = createDeps({
      findOwnerContactUsers: jest
        .fn()
        .mockResolvedValue([
          { _id: 'author-1', name: 'owner@example.com', username: 'safe-owner' },
        ]),
    });

    const result = await resolveMCPServerOwnerContacts({ server: server() }, deps);

    expect(result.get('server')).toEqual({ name: 'safe-owner' });
  });

  it('omits contacts for missing users and wholly unsafe display values', async () => {
    const missing = createDeps();
    const unsafe = createDeps({
      findOwnerContactUsers: jest
        .fn()
        .mockResolvedValue([{ _id: 'author-1', name: 'owner@example.com', username: 'x@y.test' }]),
    });

    expect(await resolveMCPServerOwnerContacts({ server: server() }, missing)).toEqual(new Map());
    expect(await resolveMCPServerOwnerContacts({ server: server() }, unsafe)).toEqual(new Map());
  });

  it('falls back to authors and logs when the ACL lookup fails', async () => {
    const error = new Error('ACL unavailable');
    const deps = createDeps({
      getFirstOwnerIdsByResource: jest.fn().mockRejectedValue(error),
      findOwnerContactUsers: jest
        .fn()
        .mockResolvedValue([{ _id: 'author-1', name: 'Author Owner' }]),
    });

    const result = await resolveMCPServerOwnerContacts({ server: server() }, deps);

    expect(result.get('server')).toEqual({ name: 'Author Owner' });
    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[MCP] Failed to resolve MCP server owner ACL entries',
      error,
    );
  });

  it('returns no contacts and logs when the user lookup fails', async () => {
    const error = new Error('Users unavailable');
    const deps = createDeps({ findOwnerContactUsers: jest.fn().mockRejectedValue(error) });

    const result = await resolveMCPServerOwnerContacts({ server: server() }, deps);

    expect(result).toEqual(new Map());
    expect(deps.logger.warn).toHaveBeenCalledWith(
      '[MCP] Failed to resolve MCP server owner users',
      error,
    );
  });

  it('does not mutate source configurations', async () => {
    const config = server();
    const deps = createDeps({
      findOwnerContactUsers: jest.fn().mockResolvedValue([{ _id: 'author-1', name: 'Owner' }]),
    });

    await resolveMCPServerOwnerContacts({ server: config }, deps);

    expect(config).toEqual(server());
    expect(config).not.toHaveProperty('owner_contact');
  });
});

describe('attachMCPServerOwnerContacts', () => {
  it('sets contacts only on servers present in the response', () => {
    const response: Record<string, { title: string; owner_contact?: { name?: string } }> = {
      listed: { title: 'Listed' },
    };

    attachMCPServerOwnerContacts(
      response,
      new Map([
        ['listed', { name: 'Owner' }],
        ['missing', { name: 'Ghost' }],
      ]),
    );

    expect(response).toEqual({ listed: { title: 'Listed', owner_contact: { name: 'Owner' } } });
  });
});

describe('listMCPServers', () => {
  const configs = {
    db: {
      type: 'sse',
      url: 'https://db.test',
      title: 'DB',
      dbId: 'resource-1',
      author: 'author-1',
    },
  } as unknown as Record<string, ParsedServerConfig>;

  it('redacts with edit permissions and adds the owner contact when enabled', async () => {
    const deps = {
      ...createDeps({
        findOwnerContactUsers: jest.fn().mockResolvedValue([{ _id: 'author-1', name: 'Owner' }]),
      }),
      computeCanEdit: jest.fn().mockResolvedValue(new Map([['db', false]])),
    };

    const result = await listMCPServers(configs, deps);

    expect(deps.computeCanEdit).toHaveBeenCalledWith(configs);
    expect(result.db.title).toBe('DB');
    expect(result.db.url).toBeUndefined();
    expect(result.db.owner_contact).toEqual({ name: 'Owner' });
  });

  it('skips the owner lookup when disabled', async () => {
    const deps = {
      ...createDeps({ enabled: false }),
      computeCanEdit: jest.fn().mockResolvedValue(new Map()),
    };

    const result = await listMCPServers(configs, deps);

    expect(deps.getFirstOwnerIdsByResource).not.toHaveBeenCalled();
    expect(result.db.owner_contact).toBeUndefined();
  });
});
