import { hasPublishedPolicies, policyUrls, publishedPolicyUrl } from '../policies';

describe('publishedPolicyUrl', () => {
  it.each([
    'javascript:alert(document.domain)',
    ' JavaScript:alert(1)',
    'java\tscript:alert(1)',
    '\u0001javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    'vbscript:msgbox(1)',
    '\u00a0javascript:alert(document.domain)',
    '\ufeffjavascript:alert(document.domain)',
    '\u2028javascript:alert(document.domain)',
    '\u3000javascript:alert(document.domain)',
  ])('publishes no link for %j, which would run script on the page that shows it', (url) => {
    expect(publishedPolicyUrl(url)).toBeUndefined();
  });

  it.each([
    ['https://example.com/privacy', 'https://example.com/privacy'],
    ['  /legal/terms  ', '/legal/terms'],
    ['//example.com/privacy', '//example.com/privacy'],
    ['\u00a0https://example.com/privacy', 'https://example.com/privacy'],
    ['mailto:privacy@example.com', 'mailto:privacy@example.com'],
  ])('publishes %j, an http(s), mailto: or relative link', (url, published) => {
    expect(publishedPolicyUrl(url)).toBe(published);
  });

  it('publishes nothing for a blank or missing link', () => {
    expect(publishedPolicyUrl('   ')).toBeUndefined();
    expect(publishedPolicyUrl(undefined)).toBeUndefined();
  });
});

describe('policyUrls', () => {
  it('keeps a safe policy link when the other one would run script', () => {
    const startupConfig = {
      interface: {
        privacyPolicy: { externalUrl: 'javascript:alert(document.domain)' },
        termsOfService: { externalUrl: 'https://example.com/terms' },
      },
    };

    expect(policyUrls(startupConfig)).toEqual({
      privacyPolicyUrl: undefined,
      termsOfServiceUrl: 'https://example.com/terms',
    });
    expect(hasPublishedPolicies(startupConfig)).toBe(true);
  });

  it('counts a script link as no published policy', () => {
    expect(
      hasPublishedPolicies({
        interface: { privacyPolicy: { externalUrl: 'javascript:alert(1)' } },
      }),
    ).toBe(false);
  });

  it('publishes the URL for the requested language', () => {
    const startupConfig = {
      interface: {
        privacyPolicy: {
          externalUrl: { nl: 'https://example.com/privacy-nl', en: 'https://example.com/privacy' },
        },
        termsOfService: {
          externalUrl: { nl: 'https://example.com/terms-nl', en: 'https://example.com/terms' },
        },
      },
    };

    expect(policyUrls(startupConfig, 'nl')).toEqual({
      privacyPolicyUrl: 'https://example.com/privacy-nl',
      termsOfServiceUrl: 'https://example.com/terms-nl',
    });
    expect(policyUrls(startupConfig, 'en')).toEqual({
      privacyPolicyUrl: 'https://example.com/privacy',
      termsOfServiceUrl: 'https://example.com/terms',
    });
  });

  it('falls back to English when the requested language is missing', () => {
    expect(publishedPolicyUrl({ en: 'https://example.com/privacy' }, 'nl')).toBe(
      'https://example.com/privacy',
    );
  });

  it('publishes nothing when the resolved locale URL would run script', () => {
    expect(
      publishedPolicyUrl({ nl: 'javascript:alert(1)', en: 'https://example.com/privacy' }, 'nl'),
    ).toBeUndefined();
  });
});
