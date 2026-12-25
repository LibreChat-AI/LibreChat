import type { OriginSettings, ArtifactOrigin } from './address';
import { resolveArtifactOrigin } from './address';

const APP = 'https://chat.example.com';
const resolve = (settings: Partial<OriginSettings>): ReturnType<typeof resolveArtifactOrigin> =>
  resolveArtifactOrigin({ appUrls: [APP], ...settings });

function valid(settings: Partial<OriginSettings>): ArtifactOrigin {
  const result = resolve(settings);
  if (!result.ok) {
    throw new Error(result.error.code);
  }
  return result.value;
}

describe('resolveArtifactOrigin', () => {
  it('serves every artifact from one host', () => {
    const origin = valid({ url: 'https://artifacts.example.com/' });
    expect(origin.of('artifact_1')).toBe('https://artifacts.example.com');
    expect(origin.serves('ARTIFACTS.example.com', 'artifact_1')).toBe(true);
    expect(origin.owns('artifacts.example.com')).toBe(true);
    expect(origin.owns('chat.example.com')).toBe(false);
    expect(origin.ancestors).toEqual([APP]);
  });

  it('gives each artifact a host of its own', () => {
    const origin = valid({ url: 'https://{artifact}.artifacts.example.com:8443' });
    const first = new URL(origin.of('artifact_1')).host;
    const second = new URL(origin.of('artifact_2')).host;
    expect(first).toMatch(/^[a-f0-9]{32}\.artifacts\.example\.com:8443$/);
    expect(first).not.toBe(second);
    expect(origin.owns(first)).toBe(true);
    expect(origin.serves(first, 'artifact_1')).toBe(true);
    expect(origin.serves(second, 'artifact_1')).toBe(false);
    expect(origin.owns('artifacts.example.com:8443')).toBe(false);
    expect(origin.owns('www.artifacts.example.com:8443')).toBe(false);
  });

  it('keeps ports apart', () => {
    const origin = valid({
      url: 'http://artifacts.localhost:3080',
      appUrls: ['http://localhost:3080'],
    });
    expect(origin.owns('artifacts.localhost:3080')).toBe(true);
    expect(origin.owns('artifacts.localhost')).toBe(false);
  });

  it.each([undefined, '', '  '])('is missing for %j', (url) => {
    expect(resolve({ url })).toEqual({ ok: false, error: { code: 'missing' } });
  });

  it.each([
    'artifacts.example.com',
    'ftp://artifacts.example.com',
    'https://artifacts.example.com/path',
    'https://artifacts.example.com?a=b',
    'https://user@artifacts.example.com',
    'https://{artifact}',
    'https://a-{artifact}.example.com',
    'https://{artifact}.{artifact}.example.com',
    'https://example.com/{artifact}',
    'https://artifacts.example.com; script-src *',
  ])('refuses %s', (url) => {
    expect(resolve({ url })).toEqual({ ok: false, error: { code: 'invalid_url' } });
  });

  it('refuses every address LibreChat itself has', () => {
    const appUrls = [`${APP}/chat`, 'https://api.example.com'];
    for (const url of [APP, 'https://API.example.com']) {
      expect(resolve({ url, appUrls })).toEqual({ ok: false, error: { code: 'same_origin' } });
    }
  });

  it('takes frame ancestors from the settings and refuses policy syntax in them', () => {
    const url = 'https://artifacts.example.com';
    const frameAncestors = ['https://one.example.com', 'https://two.example.com/'];
    expect(valid({ url, frameAncestors }).ancestors).toEqual([
      'https://one.example.com',
      'https://two.example.com',
    ]);
    for (const value of [
      '*',
      "'self'",
      'https://*.example.com',
      'https://a.example.com; img-src *',
    ]) {
      expect(resolve({ url, frameAncestors: [value] })).toEqual({
        ok: false,
        error: { code: 'invalid_ancestor', value },
      });
    }
    expect(resolve({ url, appUrls: [] })).toEqual({ ok: false, error: { code: 'no_ancestors' } });
  });
});
