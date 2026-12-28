import { applyWatermarkToCachedMessages, resolveWatermarkOptions } from '../watermark';

describe('applyWatermarkToCachedMessages', () => {
  it('writes the saved watermark onto cached attachments and files', () => {
    const next = applyWatermarkToCachedMessages(
      [
        {
          messageId: 'm1',
          attachments: [{ file_id: 'gen-1', filename: 'gen.png' }],
          files: [{ file_id: 'gen-1', filename: 'gen.png' }],
        },
      ] as never,
      'm1',
      'gen-1',
      { enabled: false },
    );

    expect(next?.[0]?.attachments?.[0]).toEqual(
      expect.objectContaining({ watermark: { enabled: false } }),
    );
    expect(next?.[0]?.files?.[0]).toEqual(
      expect.objectContaining({ watermark: { enabled: false } }),
    );
  });
});

describe('resolveWatermarkOptions', () => {
  it('uses the chat language when the watermark language is automatic', () => {
    expect(
      resolveWatermarkOptions(null, 'nl-NL', {
        enabled: true,
        userConfigurable: true,
        languages: ['en', 'nl'],
        text: { en: 'AI-generated', nl: 'Gemaakt met AI' },
        position: 'bottom-right',
        size: 'large',
        language: 'auto',
        color: 'blackTransparent',
        includeMcp: false,
      }).language,
    ).toBe('nl');
  });
});
