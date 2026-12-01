import { generateKeyPairSync } from 'node:crypto';
import type { PullRequestFetch } from '~/pulls/shared';
import type { Occurrence } from '../occurrence';
import { ProviderError } from '../provider';
import { openGitHub } from './source';

const KEY = generateKeyPairSync('rsa', { modulusLength: 2048 })
  .privateKey.export({ type: 'pkcs1', format: 'pem' })
  .toString();
const START = Date.UTC(2026, 11, 1, 12, 0, 0);

function open(id: string, answer: (url: string, init?: RequestInit) => Response) {
  const calls: string[] = [];
  const fetch: PullRequestFetch = async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${input}`);
    if (init?.method === 'POST' && input.endsWith('/access_tokens')) {
      return Response.json(
        { token: 'ghs_token1', expires_at: new Date(START + 3_600_000).toISOString() },
        { status: 201 },
      );
    }
    return answer(input, init);
  };
  const source = openGitHub(
    { app: { id, key: KEY, host: 'github.com', timeoutMs: 10_000 }, secret: 's', accessTtlMs: 0 },
    { fetch, now: () => START },
  );
  return { source, calls };
}

const comment = (author?: string): Occurrence => ({
  type: 'github.issue_comment.created',
  item: { provider: 'github', kind: 'pr', repo: 7001, number: 42 },
  actor: { id: 99, login: 'events-test[bot]', bot: true },
  occurredAt: START,
  ...(author != null && { author }),
});

describe("the GitHub source's own comments", () => {
  it("drops a comment the deployment's own app posted, so its reply wakes no agent", async () => {
    const { source, calls } = open('123456', () => Response.json({}));
    await expect(source.own?.('4400', comment('app:123456'))).resolves.toBe(true);
    // Another app's comment, and a person's, are not the deployment's own.
    await expect(source.own?.('4400', comment('app:999'))).resolves.toBe(false);
    await expect(source.own?.('4400', comment())).resolves.toBe(false);
    // A numeric app id is compared as configured, without asking GitHub.
    expect(calls).toEqual([]);
  });

  it("asks GitHub once for the app's numeric id where the config holds its client id", async () => {
    const { source, calls } = open('Iv1.example', (url) =>
      url.endsWith('/app')
        ? Response.json({ id: 123456, html_url: 'https://github.com/apps/events-test' })
        : Response.json({}),
    );
    await expect(source.own?.('4400', comment('app:123456'))).resolves.toBe(true);
    await expect(source.own?.('4400', comment('app:123456'))).resolves.toBe(true);
    expect(calls.filter((call) => call === 'GET https://api.github.com/app')).toHaveLength(1);
  });

  it("fails an app's comment while the app's own id cannot be read, and tells it once it can", async () => {
    let up = false;
    const { source } = open('Iv1.example', (url) =>
      url.endsWith('/app') && up
        ? Response.json({ id: 123456, html_url: 'https://github.com/apps/events-test' })
        : Response.json({}, { status: 502 }),
    );
    // An app's comment cannot be run as anyone else's: it could be this app's own reply.
    await expect(source.own?.('4400', comment('app:123456'))).rejects.toBeInstanceOf(ProviderError);
    // A person's comment needs no id to be told apart.
    await expect(source.own?.('4400', comment())).resolves.toBe(false);
    up = true;
    await expect(source.own?.('4400', comment('app:123456'))).resolves.toBe(true);
    await expect(source.own?.('4400', comment('app:999'))).resolves.toBe(false);
  });
});

describe('the GitHub source posting a reply', () => {
  it('posts an answer on the pull request, under the thread when there is one', async () => {
    const posted: string[] = [];
    const { source } = open('123456', (url, init) => {
      posted.push(`${url} ${init?.body}`);
      return Response.json({ id: 1 }, { status: 201 });
    });
    const reply = source.reply;
    expect(reply).toBeDefined();
    await expect(
      reply?.post('4400', { item: 'github:pr:7001#42', thread: '3200' }, 'Fixed.', 'k', 'answer'),
    ).resolves.toEqual({ ok: true });
    expect(posted).toEqual([
      'https://api.github.com/repositories/7001/pulls/42/comments/3200/replies {"body":"Fixed."}',
    ]);
  });

  it('reads a missing write permission as forbidden, and an outage as unavailable', async () => {
    const forbidden = open('123456', () => Response.json({}, { status: 403 }));
    await expect(
      forbidden.source.reply?.post('4400', { item: 'github:pr:7001#42' }, 'x', 'k', 'answer'),
    ).resolves.toEqual({ ok: false, code: 'forbidden' });
    const down = open('123456', () => Response.json({}, { status: 502 }));
    await expect(
      down.source.reply?.post('4400', { item: 'github:pr:7001#42' }, 'x', 'k', 'answer'),
    ).resolves.toEqual({ ok: false, code: 'unavailable' });
  });

  it('posts nothing for a run that failed: a pull request waits on no answer', async () => {
    const { source, calls } = open('123456', () => Response.json({ id: 1 }, { status: 201 }));
    expect(source.reply?.awaits).toBeUndefined();
    await expect(
      source.reply?.post('4400', { item: 'github:pr:7001#42' }, 'x', 'k', 'error'),
    ).resolves.toEqual({ ok: false, code: 'invalid' });
    await expect(
      source.reply?.post('4400', { item: 'linear:issue:x' }, 'x', 'k', 'answer'),
    ).resolves.toEqual({ ok: false, code: 'invalid' });
    expect(calls).toEqual([]);
  });
});
