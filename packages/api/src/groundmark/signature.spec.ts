import { createPrivateKey, createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import {
  signMessage,
  contentDigest,
  buildSignatureBase,
  ed25519Thumbprint,
  createEd25519Signer,
  GROUNDMARK_MAX_TTL_SECONDS,
} from './signature';

/** RFC 9421 Appendix B.1.4, test-key-ed25519. */
const rfcKey = createPrivateKey(
  '-----BEGIN PRIVATE KEY-----\nMC4CAQAwBQYDK2VwBCIEIJ+DYvh6SEqVTm50DFtMDoQikTmiCqirVv9mWG9qfSnF\n-----END PRIVATE KEY-----\n',
);

/** RFC 9421 Appendix B.2, test-request. */
const rfcRequest = {
  method: 'POST',
  url: 'https://example.com/foo?param=Value&Pet=dog',
  headers: {
    Host: 'example.com',
    Date: 'Tue, 20 Apr 2021 02:07:55 GMT',
    'Content-Type': 'application/json',
    'Content-Digest':
      'sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:',
    'Content-Length': '18',
  },
};

/** Parses what `createEd25519Signer` produced and checks it against the public key. */
function verifySigned(
  request: { method: string; url: string; headers?: Record<string, string> },
  added: Record<string, string>,
  key: KeyObject,
) {
  const match = /^sig1=\(([^)]*)\)(.*)$/.exec(added['signature-input']);
  if (!match) {
    throw new Error('unexpected Signature-Input');
  }
  const components = match[1].split(' ').map((c) => c.slice(1, -1));
  const params = [...match[2].matchAll(/;([a-z]+)=("[^"]*"|\d+)/g)].map(
    ([, name, value]) =>
      [name, value.startsWith('"') ? value.slice(1, -1) : Number(value)] as [
        string,
        string | number,
      ],
  );
  const { base } = buildSignatureBase(
    { ...request, headers: { ...request.headers, ...added } },
    components,
    params,
  );
  const signature = Buffer.from(/^sig1=:(.*):$/.exec(added.signature)![1], 'base64');
  return {
    components,
    params: Object.fromEntries(params),
    valid: verify(null, Buffer.from(base), createPublicKey(key), signature),
  };
}

describe('RFC 9421 signing', () => {
  it('reproduces the Appendix B.2.6 ed25519 signature', () => {
    const { signatureInput, signature } = signMessage({
      key: rfcKey,
      request: rfcRequest,
      label: 'sig-b26',
      components: ['date', '@method', '@path', '@authority', 'content-type', 'content-length'],
      params: [
        ['created', 1618884473],
        ['keyid', 'test-key-ed25519'],
      ],
    });

    expect(signatureInput).toBe(
      'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
    );
    expect(signature).toBe(
      'sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:',
    );
  });

  it('builds the Appendix B.2.6 signature base', () => {
    const { base } = buildSignatureBase(
      rfcRequest,
      ['date', '@method', '@path', '@authority', 'content-type', 'content-length'],
      [
        ['created', 1618884473],
        ['keyid', 'test-key-ed25519'],
      ],
    );
    expect(base).toBe(
      [
        '"date": Tue, 20 Apr 2021 02:07:55 GMT',
        '"@method": POST',
        '"@path": /foo',
        '"@authority": example.com',
        '"content-type": application/json',
        '"content-length": 18',
        '"@signature-params": ("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
      ].join('\n'),
    );
  });

  it('derives @authority without the default port and @target-uri with the query', () => {
    const { base } = buildSignatureBase(
      { method: 'get', url: 'https://Supplier.Example.com:443/agent/orders?status=open' },
      ['@method', '@authority', '@target-uri'],
      [],
    );
    expect(base.split('\n').slice(0, 3)).toEqual([
      '"@method": GET',
      '"@authority": supplier.example.com',
      '"@target-uri": https://supplier.example.com/agent/orders?status=open',
    ]);
  });

  it('leaves the fragment and userinfo out of @target-uri, as they are never sent', () => {
    const { base } = buildSignatureBase(
      { method: 'GET', url: 'https://u:p@supplier.example.com/agent/orders?status=open#top' },
      ['@target-uri'],
      [],
    );
    expect(base.split('\n')[0]).toBe(
      '"@target-uri": https://supplier.example.com/agent/orders?status=open',
    );
  });

  it('refuses a covered header the request does not carry', () => {
    expect(() =>
      buildSignatureBase({ method: 'GET', url: 'https://example.com/' }, ['x-account'], []),
    ).toThrow('covered header x-account is not on the request');
  });

  it('computes RFC 9530 Content-Digest', () => {
    expect(contentDigest('{"hello": "world"}\n')).toBe(
      'sha-256=:RK/0qy18MlBSVnWgjwz6lZEWjP/lF5HF9bvEF8FabDg=:',
    );
  });
});

describe('Groundmark signer', () => {
  const { privateKey } = generateKeyPairSync('ed25519');
  const signer = createEd25519Signer({ domain: 'Agent.Example.com.', privateKey });
  const url = 'https://supplier.example.com/agent/orders?status=open';

  it('signs a GET with the read-only profile', async () => {
    const added = await signer.sign({ method: 'GET', url, now: 1_800_000_000 });
    const result = verifySigned({ method: 'GET', url }, added, privateKey);

    expect(result.valid).toBe(true);
    expect(result.components).toEqual(['@method', '@authority', '@target-uri']);
    expect(result.params).toEqual({
      created: 1_800_000_000,
      expires: 1_800_000_060,
      keyid: 'agent.example.com',
      alg: 'ed25519',
    });
    expect(added['content-digest']).toBeUndefined();
  });

  it('covers Content-Digest and the nonce for a state-changing request', async () => {
    const body = '{"challenge":"gmlink_abc"}';
    const headers = { 'Content-Type': 'application/json' };
    const added = await signer.sign({ method: 'POST', url, headers, body, nonce: 'n-123' });
    const result = verifySigned({ method: 'POST', url, headers }, added, privateKey);

    expect(result.valid).toBe(true);
    expect(result.components).toContain('content-digest');
    expect(added['content-digest']).toBe(contentDigest(body));
    expect(result.params.nonce).toBe('n-123');
  });

  it('covers headers the caller names, so a model-set header cannot be swapped', async () => {
    const headers = { 'X-Account': 'northwind' };
    const added = await signer.sign({ method: 'GET', url, headers, coverHeaders: ['X-Account'] });

    expect(verifySigned({ method: 'GET', url, headers }, added, privateKey).valid).toBe(true);
    expect(
      verifySigned({ method: 'GET', url, headers: { 'X-Account': 'contoso' } }, added, privateKey)
        .valid,
    ).toBe(false);
  });

  it('fails verification when the URL changes after signing', async () => {
    const added = await signer.sign({ method: 'GET', url });
    expect(verifySigned({ method: 'GET', url: `${url}&status=all` }, added, privateKey).valid).toBe(
      false,
    );
  });

  it('signs a URL with a fragment so the request as sent verifies', async () => {
    const added = await signer.sign({ method: 'GET', url: `${url}#details` });
    expect(verifySigned({ method: 'GET', url }, added, privateKey).valid).toBe(true);
  });

  it('refuses a URL carrying credentials', async () => {
    await expect(
      signer.sign({ method: 'GET', url: 'https://u:p@supplier.example.com/agent/orders' }),
    ).rejects.toThrow('must not carry credentials');
  });

  it('puts the kid after the domain in keyid', async () => {
    const rotated = createEd25519Signer({ domain: 'agent.example.com', kid: 'k2', privateKey });
    const added = await rotated.sign({ method: 'GET', url });
    expect(added['signature-input']).toContain(';keyid="agent.example.com#k2"');
  });

  it.each(['Signature', 'signature-input', 'Content-Digest'])(
    'refuses a request that already carries %s',
    async (name) => {
      await expect(signer.sign({ method: 'GET', url, headers: { [name]: 'x' } })).rejects.toThrow(
        `already carries a ${name.toLowerCase()} header`,
      );
    },
  );

  it('refuses to cover headers it writes itself', async () => {
    await expect(signer.sign({ method: 'GET', url, coverHeaders: ['signature'] })).rejects.toThrow(
      'signature is written by the signer',
    );
  });

  it.each([0, GROUNDMARK_MAX_TTL_SECONDS + 1, 1.5])(
    'refuses a %s s validity window',
    async (ttl) => {
      await expect(signer.sign({ method: 'GET', url, ttlSeconds: ttl })).rejects.toThrow(
        'ttlSeconds',
      );
    },
  );

  it('reports the thumbprint of its own key', () => {
    expect(signer.thumbprint).toBe(ed25519Thumbprint(createPublicKey(privateKey)));
  });

  it('computes the RFC 8037 Appendix A.3 JWK thumbprint', () => {
    const key = createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: '11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo' },
      format: 'jwk',
    });
    expect(ed25519Thumbprint(key)).toBe('kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k');
  });

  it('accepts only Ed25519 private keys', () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    expect(() => createEd25519Signer({ domain: 'a.example.com', privateKey: rsa })).toThrow(
      'Ed25519 private keys',
    );
    expect(() =>
      createEd25519Signer({ domain: 'a.example.com', privateKey: createPublicKey(privateKey) }),
    ).toThrow('Ed25519 private keys');
  });
});
