import { encodeActionHost, resolveActionDestination, resolveActionDomains } from './domains';
import { isActionDomainAllowed } from '~/auth/domain';

const rawSpec = (url: string) =>
  JSON.stringify({ servers: [{ url }], paths: { '/test': { get: {} } } });

const actions = ['https://a.example', 'https://b.example', 'https://c.example'].map((domain) => ({
  metadata: { domain, raw_spec: rawSpec(domain) },
}));

describe('resolveActionDestination', () => {
  it.each([
    ['http://127.0.0.1', 'http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080'],
    ['http://[::1]', 'http://[::1]:8080/v1', 'http://[::1]:8080'],
    ['http://127.0.0.1', 'http://127.0.0.1/v1:8080#8090', 'http://127.0.0.1:80'],
    ['example.com', 'https://example.com/v1', 'https://example.com:443'],
  ])('authorizes the executable origin for %s and %s', (domain, url, origin) => {
    expect(resolveActionDestination(domain, rawSpec(url))?.origin).toBe(origin);
  });

  it('rejects contradictory origins or a missing spec', () => {
    expect(
      resolveActionDestination('https://a.example:443', rawSpec('https://a.example:8443')),
    ).toBeNull();
    expect(resolveActionDestination('https://a.example', rawSpec('https://b.example'))).toBeNull();
    expect(resolveActionDestination('https://a.example')).toBeNull();
  });
});

describe('resolveActionDomains', () => {
  const domainParser = jest.fn(async (domain: string) => `enc_${domain}`);

  beforeEach(() => {
    domainParser.mockClear();
  });

  it('starts every check before any resolves and keeps action order', async () => {
    const started: string[] = [];
    const releases: Array<() => void> = [];
    const isActionDomainAllowed = jest.fn(
      (domain?: string | null) =>
        new Promise<boolean>((resolve) => {
          started.push(domain as string);
          releases.push(() => resolve(domain !== 'https://b.example:443'));
        }),
    );

    const pending = resolveActionDomains(actions, {
      allowedDomains: ['a.example'],
      allowedAddresses: ['10.0.0.1:80'],
      domainParser,
      isActionDomainAllowed,
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(started).toEqual(actions.map((a) => `${a.metadata.domain}:443`));
    releases.reverse().forEach((release) => release());

    expect(await pending).toEqual([
      { domain: 'enc_https://a.example', spec: expect.any(Object) },
      {
        domain: 'enc_https://b.example',
        refusal: expect.stringContaining('https://b.example:443'),
      },
      { domain: 'enc_https://c.example', spec: expect.any(Object) },
    ]);
    expect(isActionDomainAllowed).toHaveBeenCalledWith(
      'https://a.example:443',
      ['a.example'],
      ['10.0.0.1:80'],
    );
    expect(domainParser).toHaveBeenCalledWith('https://a.example', true);
  });

  it.each(['127.0.0.1', '[::1]'])(
    'does not let an exemption for another port authorize stored actions to %s',
    async (host) => {
      const domain = `http://${host}`;
      const [allowed, denied] = await resolveActionDomains(
        [
          { metadata: { domain, raw_spec: rawSpec(`${domain}:8080`) } },
          { metadata: { domain, raw_spec: rawSpec(`${domain}:8081`) } },
        ],
        {
          allowedAddresses: [`${host}:8080`],
          domainParser,
          isActionDomainAllowed,
        },
      );
      expect(allowed.spec).toBeDefined();
      expect(denied.spec).toBeUndefined();
    },
  );

  it.each([
    ['https://93.184.216.34', ['https://a.example'], 'https://93.184.216.34:443', 'allowedDomains'],
    ['http://10.0.0.5', ['10.0.0.5'], 'http://10.0.0.5:80', 'allowedAddresses'],
    ['http://10.0.0.5', undefined, 'http://10.0.0.5:80', 'allowedAddresses'],
  ])(
    'names the origin of %s and the setting that refused it',
    async (domain, list, origin, key) => {
      const url = `${domain.replace('://', '://user:hunter2@')}/private/path?key=hunter2`;
      const [{ spec, refusal }] = await resolveActionDomains(
        [{ action_id: 'act1', metadata: { domain, raw_spec: rawSpec(url) } }],
        { allowedDomains: list, domainParser, isActionDomainAllowed },
      );

      expect(spec).toBeUndefined();
      expect(refusal).toBe(
        `[Actions] Action "act1" was left out: ${origin} is not allowed by actions.${key} in librechat.yaml`,
      );
    },
  );

  it('says when the spec is the problem, without repeating it', async () => {
    const [{ refusal }] = await resolveActionDomains(
      [
        {
          action_id: 'act1',
          metadata: { domain: 'https://a.example', raw_spec: rawSpec('https://b.example/secret') },
        },
      ],
      { domainParser, isActionDomainAllowed },
    );

    expect(refusal).toContain('Action "act1" was left out: its OpenAPI spec');
    expect(refusal).not.toMatch(/example|secret/);
  });

  it('returns an empty list for no actions', async () => {
    const isActionDomainAllowed = jest.fn();
    await expect(
      resolveActionDomains([], { domainParser, isActionDomainAllowed }),
    ).resolves.toEqual([]);
    expect(isActionDomainAllowed).not.toHaveBeenCalled();
  });

  it('rejects when a check throws', async () => {
    const isActionDomainAllowed = jest.fn(async (domain?: string | null) => {
      if (domain === 'https://b.example:443') {
        throw new Error('dns failure');
      }
      return true;
    });
    await expect(
      resolveActionDomains(actions, { domainParser, isActionDomainAllowed }),
    ).rejects.toThrow('dns failure');
  });
});

describe('encodeActionHost', () => {
  it('keeps a short host readable and stores nothing', () => {
    expect(encodeActionHost('a.example')).toEqual({ key: 'a---example' });
  });

  it('distinguishes ports and host suffixes even when the host prefix is the same', () => {
    const hosts = ['api.example.com:8443', 'api.example.com:9443', 'api.example.io:8443'];
    expect(new Set(hosts.map((host) => encodeActionHost(host).key)).size).toBe(hosts.length);
  });

  it.each(['api.example.com', 'api.example.com:8443', 'api:3000', 'db:81', 'api:1'])(
    'encodes %s to a valid tool-name key and returns the value to store',
    (host) => {
      const { key, encoded } = encodeActionHost(host);

      expect(key).toMatch(/^[a-zA-Z0-9_-]{1,10}$/);
      expect(Buffer.from(encoded ?? '', 'base64').toString('utf-8')).toBe(host);
    },
  );
});
