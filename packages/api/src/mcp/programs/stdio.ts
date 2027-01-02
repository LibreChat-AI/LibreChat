import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { StdioServerParameters } from '@modelcontextprotocol/client/stdio';

/** The SDK exposes its pipe before start, so even startup output can be drained. */
export function createStdioTransport(
  parameters: StdioServerParameters,
  log: (message: string) => void,
): StdioClientTransport {
  const transport = new StdioClientTransport(parameters);
  const stream = transport.stderr;
  if (stream) {
    // A data listener starts flowing mode. It keeps flowing after the first chunk.
    // Log only that there was output, since even a single line can contain secrets.
    const report = () => log('An MCP program wrote to stderr');
    stream.once('data', report);
    stream.once('close', () => stream.off('data', report));
  }
  return transport;
}
