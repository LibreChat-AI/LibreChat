import { EModelEndpoint } from 'librechat-data-provider';
import type { TConversation } from 'librechat-data-provider';
import { getLocalStorageItems } from '../localStorage';
import buildDefaultConvo from '../buildDefaultConvo';

jest.mock('../localStorage', () => ({
  getLocalStorageItems: jest.fn(() => ({
    lastSelectedModel: {},
    lastSelectedTools: [],
    lastConversationSetup: null,
  })),
}));

const models = ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3'];
const conversation: TConversation = {
  conversationId: 'test',
  title: 'Test',
  createdAt: '2026-10-20T00:00:00Z',
  updatedAt: '2026-10-20T00:00:00Z',
  endpoint: 'MiniMax' as EModelEndpoint,
  endpointType: EModelEndpoint.custom,
};

const build = (model?: string, endpoint = 'MiniMax') =>
  buildDefaultConvo({
    models,
    conversation,
    endpoint: endpoint as EModelEndpoint,
    lastConversationSetup: model ? { ...conversation, model } : null,
  });

describe('MiniMax saved model selection', () => {
  afterEach(() => jest.clearAllMocks());

  it('defaults a fresh conversation to M4', () => {
    expect(build().model).toBe('MiniMax-M4');
  });

  it.each(['MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.7', 'my-minimax-deployment'])(
    'preserves the saved model %s',
    (model) => {
      expect(build(model).model).toBe(model);
      expect(models).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3']);
    },
  );

  it('preserves a legacy model stored in local storage', () => {
    jest.mocked(getLocalStorageItems).mockReturnValueOnce({
      lastSelectedModel: { MiniMax: 'MiniMax-M2.5' },
      lastSelectedTools: [],
      lastConversationSetup: null,
    });
    expect(build().model).toBe('MiniMax-M2.5');
  });

  it('ignores a model restored from a different endpoint', () => {
    expect(build('unavailable', 'OtherProvider').model).toBe('MiniMax-M4');
  });
});
