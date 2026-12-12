import { AuthType } from 'librechat-data-provider';
import { createOCRAuthLoader } from './auth';

describe('OCR credential loader', () => {
  it('returns deployment and user sources with a trusted destination', async () => {
    const lookup = jest.fn().mockResolvedValue('saved-url');
    const load = createOCRAuthLoader({
      env: { OCR_API_KEY: 'operator-key', OCR_BASEURL: AuthType.USER_PROVIDED },
      getUserPluginAuthValue: lookup,
    });
    const result = await load({
      userId: 'user-1',
      authFields: ['OCR_API_KEY', 'OCR_BASEURL'],
    });
    expect(result).toEqual({
      values: {
        OCR_API_KEY: { value: 'operator-key', source: 'deployment' },
        OCR_BASEURL: { value: 'saved-url', source: 'user' },
      },
      trustedBaseURL: undefined,
    });
    expect(lookup).toHaveBeenCalledWith('user-1', 'OCR_BASEURL', true);
  });

  it('keeps an operator URL trusted without a saved-key lookup', async () => {
    const lookup = jest.fn();
    const load = createOCRAuthLoader({
      env: { OCR_BASEURL: 'https://operator.example.test/v1', OCR_API_KEY: 'operator-key' },
      getUserPluginAuthValue: lookup,
    });
    const result = await load({ userId: 'user-1', authFields: ['OCR_BASEURL', 'OCR_API_KEY'] });
    expect(result.trustedBaseURL).toBe('https://operator.example.test/v1');
    expect(result.values.OCR_BASEURL.source).toBe('deployment');
    expect(lookup).not.toHaveBeenCalled();
  });

  it('leaves an absent optional URL unset but propagates lookup failures', async () => {
    const missing = Object.assign(new Error('missing'), { code: 'PLUGIN_AUTH_NOT_FOUND' });
    const lookup = jest
      .fn()
      .mockRejectedValueOnce(missing)
      .mockRejectedValueOnce(new Error('offline'));
    const load = createOCRAuthLoader({ env: {}, getUserPluginAuthValue: lookup });
    await expect(
      load({ userId: 'user-1', authFields: ['OCR_BASEURL'], optional: new Set(['OCR_BASEURL']) }),
    ).resolves.toEqual({ values: { OCR_BASEURL: { source: 'user' } }, trustedBaseURL: undefined });
    await expect(
      load({ userId: 'user-1', authFields: ['OCR_BASEURL'], optional: new Set(['OCR_BASEURL']) }),
    ).rejects.toThrow('offline');
  });
});
