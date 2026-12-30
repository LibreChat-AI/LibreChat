import { getGeminiImageModel, supportsGeminiImageSize } from './gemini';

it('uses Flash Lite Image only where available and preserves configured image models', () => {
  const lite = 'gemini-3.1-flash-lite-image';
  expect(getGeminiImageModel(undefined, 'global', false)).toBe(lite);
  expect(getGeminiImageModel('', 'us-central1', true)).toBe(lite);
  expect(getGeminiImageModel(undefined, 'us-central1', false)).toBe('gemini-2.5-flash-image');
  expect(getGeminiImageModel('gemini-3.1-flash-image', 'us-central1', false)).toBe(
    'gemini-3.1-flash-image',
  );
  expect(supportsGeminiImageSize(lite)).toBe(false);
  expect(supportsGeminiImageSize('gemini-3.1-flash-image')).toBe(true);
});
