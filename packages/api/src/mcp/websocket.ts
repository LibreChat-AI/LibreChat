import { WebSocket } from 'undici';
import { JSONRPCMessageSchema } from '@modelcontextprotocol/sdk/types.js';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import type { Dispatcher } from 'undici';

/**
 * The SDK's `WebSocketClientTransport` with a dispatcher, so the caller decides which address the
 * socket connects to. The SDK's own class takes only a URL and resolves the host by itself.
 */
export class DispatchedWebSocketTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private socket?: InstanceType<typeof WebSocket>;

  constructor(
    private readonly url: URL,
    private readonly dispatcher: Dispatcher,
  ) {}

  start(): Promise<void> {
    if (this.socket) {
      throw new Error('WebSocket transport already started');
    }
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(this.url, { protocols: 'mcp', dispatcher: this.dispatcher });
      this.socket = socket;
      socket.onerror = (event) => {
        const error = event.error instanceof Error ? event.error : new Error(event.message);
        reject(error);
        this.onerror?.(error);
      };
      socket.onopen = () => resolve();
      socket.onclose = () => this.onclose?.();
      socket.onmessage = (event) => {
        let message: JSONRPCMessage;
        try {
          message = JSONRPCMessageSchema.parse(JSON.parse(event.data));
        } catch (error) {
          this.onerror?.(error instanceof Error ? error : new Error('Invalid WebSocket message'));
          return;
        }
        this.onmessage?.(message);
      };
    });
  }

  async close(): Promise<void> {
    this.socket?.close();
  }

  async send(message: JSONRPCMessage): Promise<void> {
    if (!this.socket) {
      throw new Error('Not connected');
    }
    this.socket.send(JSON.stringify(message));
  }
}
