const mockSaveMessage = jest.fn();
const mockSearchConversation = jest.fn();
const mockSendEvent = jest.fn();
const mockSendError = jest.fn().mockResolvedValue(undefined);
const mockRejectUnprotectedDeniedMessage = jest.fn(() => false);
const mockStampPrivateTextMessage = jest.fn((_req, message) => message);
const mockSavePrivateTextMessage = jest.fn();
const mockResolveDeniedChatConversation = jest.fn();

jest.mock('@librechat/api', () => ({
  sendEvent: (...args) => mockSendEvent(...args),
  rejectUnprotectedDeniedMessage: (...args) => mockRejectUnprotectedDeniedMessage(...args),
  stampPrivateTextMessage: (...args) => mockStampPrivateTextMessage(...args),
  savePrivateTextMessage: (...args) => mockSavePrivateTextMessage(...args),
  resolveDeniedChatConversation: (...args) => mockResolveDeniedChatConversation(...args),
}));
jest.mock('librechat-data-provider', () => ({
  getResponseSender: () => 'AI',
  ViolationTypes: { MESSAGE_LIMIT: 'message_limit' },
}));
jest.mock('~/models', () => ({
  saveMessage: (...args) => mockSaveMessage(...args),
  searchConversation: (...args) => mockSearchConversation(...args),
}));
jest.mock('~/server/middleware/error', () => ({
  sendError: (...args) => mockSendError(...args),
}));

const denyRequest = require('./denyRequest');

const createRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });
const createResumeReq = () => ({
  method: 'POST',
  originalUrl: '/api/agents/chat/resume?generationProtocolVersion=2',
  user: { id: 'owner' },
  body: {
    conversationId: 'conversation-1',
    actionId: 'action-1',
    answer: 'Yes, continue',
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  mockRejectUnprotectedDeniedMessage.mockReturnValue(false);
  mockStampPrivateTextMessage.mockImplementation((_req, message) => message);
});

describe('denyRequest on POST /api/agents/chat/resume', () => {
  it('returns 429 for a message limit denial without streaming or saving', async () => {
    const details = {
      type: 'message_limit',
      max: 1,
      limiter: 'ip',
      windowInMinutes: 1,
      resetAt: 1797900000000,
    };
    const req = createResumeReq();
    const res = createRes();

    await denyRequest(req, res, details);

    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({ message: JSON.stringify(details) });
    expect(mockRejectUnprotectedDeniedMessage).not.toHaveBeenCalled();
    expect(mockResolveDeniedChatConversation).not.toHaveBeenCalled();
    expect(mockSavePrivateTextMessage).not.toHaveBeenCalled();
    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
    expect(mockSendError).not.toHaveBeenCalled();
  });

  it.each([
    ['a ban', { type: 'ban' }, '{"type":"ban"}'],
    ['a moderation error', 'error in moderation check', 'error in moderation check'],
  ])('returns 403 for %s without streaming or saving', async (_label, errorMessage, text) => {
    const req = createResumeReq();
    const res = createRes();

    await denyRequest(req, res, errorMessage);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith({ message: text });
    expect(mockSavePrivateTextMessage).not.toHaveBeenCalled();
    expect(mockSaveMessage).not.toHaveBeenCalled();
    expect(mockSendEvent).not.toHaveBeenCalled();
    expect(mockSendError).not.toHaveBeenCalled();
  });
});

it('keeps the event-stream denial for a regular chat message', async () => {
  const req = {
    method: 'POST',
    originalUrl: '/api/agents/chat',
    user: { id: 'owner' },
    body: { text: 'hello', messageId: 'message-1', conversationId: 'conversation-1' },
  };
  const res = {};
  mockResolveDeniedChatConversation.mockResolvedValue(null);

  await denyRequest(req, res, { type: 'message_limit' });

  expect(mockSendEvent).toHaveBeenCalledTimes(1);
  expect(mockSendError).toHaveBeenCalledTimes(1);
  expect(res.status).toBeUndefined();
});
