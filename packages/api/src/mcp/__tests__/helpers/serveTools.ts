import type { MCPConnection } from '~/mcp/connection';

/** Answers the connection's `tools/list` requests without a server. */
export function serveTools(connection: MCPConnection, listTools: jest.Mock): void {
  jest
    .spyOn(connection, 'request')
    .mockImplementation(({ params }, options) => listTools(params, options));
}
