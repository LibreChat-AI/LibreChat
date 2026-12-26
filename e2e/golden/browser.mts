import assert from 'node:assert/strict';
import type { Harness } from './harness.mts';
import type { Client } from './client.mts';
import { text } from './json.mts';

/** A browser of the person who signs in at the provider. */
export class Browser {
  private cookies = new Map<string, string>();
  private harness: Harness;

  constructor(harness: Harness) {
    this.harness = harness;
  }

  async open(path: string, options: Parameters<Client['request']>[1] = {}) {
    const cookie = [...this.cookies].map((pair) => pair.join('=')).join('; ');
    const response = await this.harness.client.request(path, {
      ...options,
      headers: {
        ...options.headers,
        cookie,
        origin: this.harness.server.origin,
        'sec-fetch-site': 'same-origin',
      },
    });
    for (const line of response.headers.getSetCookie()) {
      const [name, value] = line.split(';')[0].split(/=(.*)/s);
      this.cookies.set(name, value);
    }
    return response;
  }

  /** Signs in at the provider's address and comes back with its answer. */
  async agree(address: string | null): Promise<string> {
    assert.ok(address && address.startsWith(this.harness.identity.issuer), `sent to ${address}`);
    const back = await this.open(this.harness.identity.agree(address));
    assert.equal(back.status, 302);
    return back.headers.get('location') ?? '';
  }

  /** Signs the person in to the app, and returns the token of their session. */
  async signIn(): Promise<string> {
    const start = await this.open('/oauth/openid');
    await this.agree(start.headers.get('location'));
    const refreshed = await this.open('/api/auth/refresh', { method: 'POST' });
    return text(await refreshed.json(), 'token');
  }
}
