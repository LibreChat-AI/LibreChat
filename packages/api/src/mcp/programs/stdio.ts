import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { StdioServerParameters } from '@modelcontextprotocol/client/stdio';

/** The SDK exposes its pipe before start, so even startup output can be drained. */
export function createStdioTransport(
  serverName: string,
  parameters: StdioServerParameters,
  log: (message: string) => void,
): StdioClientTransport {
  const transport = new StdioClientTransport(parameters);
  const stream = transport.stderr;
  if (stream) {
    // A data listener starts flowing mode. It keeps flowing after the first chunk.
    // Quote the configured name so it stays on one line. The output can contain secrets.
    const report = () => log(`MCP server ${JSON.stringify(serverName)} wrote to stderr`);
    stream.once('data', report);
    stream.once('close', () => stream.off('data', report));
  }
  return transport;
}
