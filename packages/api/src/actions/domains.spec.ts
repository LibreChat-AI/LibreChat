import { resolveActionDestination, resolveActionDomains } from './domains';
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
      { domain: 'enc_https://b.example' },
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
