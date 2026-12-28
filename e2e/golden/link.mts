import net from 'node:net';
import type { AddressInfo } from 'node:net';

/**
 * Passes on what the app and the process that executes runs send each other, one connection for
 * each run, and can lose an answer: that process has given it, and the app's connection breaks.
 */
export class Link {
  url = '';
  private lost: (() => void) | undefined;
  private server: net.Server;

  /** `target` is the address of that process, which is known only when it starts. */
  constructor(target: () => string) {
    this.server = net.createServer((app) => {
      const { hostname, port } = new URL(target());
      const host = net.connect(Number(port), hostname);
      app.pipe(host);
      host.on('data', (part) => {
        if (this.lost) {
          this.lost();
          this.lost = undefined;
          app.unpipe(host);
          app.resetAndDestroy();
        }
        if (!app.destroyed) app.write(part);
      });
      host.on('end', () => app.end());
      host.on('error', () => app.destroy());
      app.on('error', () => undefined);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  stop(): Promise<void> {
    return new Promise((resolve) => this.server.close(() => resolve()));
  }

  /** Loses the next answer, and resolves when it has. */
  loseAnswer(): Promise<void> {
    return new Promise((resolve) => {
      this.lost = resolve;
    });
  }
}
