import {
  applyWatermarkToAttachments,
  createUpdateMessageWatermarkHandler,
  parseWatermarkPatch,
} from './watermark';

describe('parseWatermarkPatch', () => {
  it('requires enabled boolean', () => {
    expect(parseWatermarkPatch({}).ok).toBe(false);
    expect(parseWatermarkPatch({ enabled: 'yes' }).ok).toBe(false);
  });

  it('accepts enabled-only and style fields', () => {
    expect(parseWatermarkPatch({ enabled: true })).toEqual({
      ok: true,
      watermark: { enabled: true },
    });
    expect(
      parseWatermarkPatch({
        enabled: true,
        color: 'whiteTransparent',
        size: 'large',
        position: 'top-left',
        language: 'nl',
      }),
    ).toEqual({
      ok: true,
      watermark: {
        enabled: true,
        color: 'whiteTransparent',
        size: 'large',
        position: 'top-left',
        language: 'nl',
      },
    });
  });

  it('rejects unknown enums', () => {
    expect(parseWatermarkPatch({ enabled: true, color: 'red' }).ok).toBe(false);
    expect(parseWatermarkPatch({ enabled: true, size: 'xl' }).ok).toBe(false);
    expect(parseWatermarkPatch({ enabled: true, position: 'center' }).ok).toBe(false);
    expect(parseWatermarkPatch({ enabled: true, language: 'deutsch' }).ok).toBe(false);
    expect(parseWatermarkPatch({ enabled: true, language: 'es' })).toEqual({
      ok: true,
      watermark: { enabled: true, language: 'es' },
    });
  });
});

describe('applyWatermarkToAttachments', () => {
  const base = [
    { file_id: 'a', filename: 'a.png' },
    { file_id: 'b', filename: 'b.png', watermark: { enabled: false } },
  ];

  it('sets watermark on the matching attachment without mutating others', () => {
    const result = applyWatermarkToAttachments(base, 'b', { enabled: true });
    expect(result.ok).toBe(true);
    if (!result.ok) {
      throw new Error('expected success');
    }
    expect(result.attachments[0]).toEqual(base[0]);
    expect(result.attachments[1]).toEqual({
      file_id: 'b',
      filename: 'b.png',
      watermark: { enabled: true },
    });
    expect(result.watermark).toEqual({ enabled: true });
    expect(base[1].watermark?.enabled).toBe(false);
  });

  it('merges style fields and preserves them when toggling off', () => {
    const withStyle = [
      {
        file_id: 'b',
        watermark: {
          enabled: true,
          color: 'black',
          size: 'small',
          position: 'topLeft',
          language: 'en',
        },
      },
    ];
    const off = applyWatermarkToAttachments(withStyle, 'b', { enabled: false });
    expect(off.ok && off.watermark).toEqual({
      enabled: false,
      color: 'black',
      size: 'small',
      position: 'topLeft',
      language: 'en',
    });

    const colorChange = applyWatermarkToAttachments(withStyle, 'b', {
      enabled: true,
      color: 'whiteTransparent',
    });
    expect(colorChange.ok && colorChange.watermark).toEqual({
      enabled: true,
      color: 'whiteTransparent',
      size: 'small',
      position: 'topLeft',
      language: 'en',
    });
  });

  it('returns not_found when file_id is missing', () => {
    expect(applyWatermarkToAttachments(base, 'missing', { enabled: true })).toEqual({
      ok: false,
      error: 'not_found',
    });
  });

  it('returns invalid for bad args', () => {
    expect(applyWatermarkToAttachments(base, '', { enabled: true })).toEqual({
      ok: false,
      error: 'invalid',
    });
    expect(
      applyWatermarkToAttachments(base, 'a', { enabled: 'yes' as unknown as boolean }),
    ).toEqual({
      ok: false,
      error: 'invalid',
    });
  });
});

describe('createUpdateMessageWatermarkHandler', () => {
  it('writes the saved watermark onto message files as well as attachments', async () => {
    const updateMessage = jest.fn().mockResolvedValue({});
    const handler = createUpdateMessageWatermarkHandler({
      getMessages: async () => [
        {
          conversationId: 'c1',
          attachments: [{ file_id: 'gen-1', filename: 'gen.png' }],
          files: [{ file_id: 'gen-1', filename: 'gen.png' }],
        },
      ],
      updateMessage,
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    await handler(
      {
        params: { conversationId: 'c1', messageId: 'm1' },
        body: { file_id: 'gen-1', enabled: false },
        user: { id: 'user-1' },
        config: {
          fileConfig: {
            imageGeneration: { watermark: { enabled: true, userConfigurable: true } },
          },
        },
      } as never,
      res as never,
    );

    expect(updateMessage).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        messageId: 'm1',
        attachments: [expect.objectContaining({ file_id: 'gen-1', watermark: { enabled: false } })],
        files: [expect.objectContaining({ file_id: 'gen-1', watermark: { enabled: false } })],
      }),
    );
    expect(res.status).toHaveBeenCalledWith(200);
  });

  it('applies forced retention after saving a watermark choice', async () => {
    const applyForcedRetention = jest.fn().mockResolvedValue(undefined);
    const handler = createUpdateMessageWatermarkHandler({
      getMessages: async () => [
        {
          conversationId: 'c1',
          attachments: [{ file_id: 'gen-1', filename: 'gen.png' }],
        },
      ],
      updateMessage: jest.fn().mockResolvedValue({}),
      applyForcedRetention,
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const req = {
      params: { conversationId: 'c1', messageId: 'm1' },
      body: { file_id: 'gen-1', enabled: false },
      user: { id: 'user-1' },
      config: {
        fileConfig: {
          imageGeneration: { watermark: { enabled: true, userConfigurable: true } },
        },
        interfaceConfig: { retention: true },
      },
    };

    await handler(req as never, res as never);

    expect(applyForcedRetention).toHaveBeenCalledWith(
      expect.objectContaining({
        conversationId: 'c1',
        messageId: 'm1',
      }),
    );
  });

  it('rejects a watermark update when the label is not user-configurable', async () => {
    const updateMessage = jest.fn();
    const handler = createUpdateMessageWatermarkHandler({
      getMessages: async () => [{ conversationId: 'c1', attachments: [{ file_id: 'gen-1' }] }],
      updateMessage,
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    await handler(
      {
        params: { conversationId: 'c1', messageId: 'm1' },
        body: { file_id: 'gen-1', enabled: false },
        user: { id: 'user-1' },
        config: { fileConfig: { imageGeneration: { watermark: { enabled: true } } } },
      } as never,
      res as never,
    );

    expect(res.status).toHaveBeenCalledWith(403);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('returns 404 when the target file is missing from the message', async () => {
    const updateMessage = jest.fn();
    const handler = createUpdateMessageWatermarkHandler({
      getMessages: async () => [
        { conversationId: 'c1', attachments: [{ file_id: 'other' }], files: [] },
      ],
      updateMessage,
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    await handler(
      {
        params: { conversationId: 'c1', messageId: 'm1' },
        body: { file_id: 'gen-1', enabled: true },
        user: { id: 'user-1' },
        config: {
          fileConfig: {
            imageGeneration: { watermark: { enabled: true, userConfigurable: true } },
          },
        },
      } as never,
      res as never,
    );

    expect(res.status).toHaveBeenCalledWith(404);
    expect(updateMessage).not.toHaveBeenCalled();
  });

  it('returns 401 when the request has no user', async () => {
    const handler = createUpdateMessageWatermarkHandler({
      getMessages: async () => [],
      updateMessage: jest.fn(),
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    await handler(
      {
        params: { conversationId: 'c1', messageId: 'm1' },
        body: { file_id: 'gen-1', enabled: true },
        config: {
          fileConfig: {
            imageGeneration: { watermark: { enabled: true, userConfigurable: true } },
          },
        },
      } as never,
      res as never,
    );

    expect(res.status).toHaveBeenCalledWith(401);
  });
});
