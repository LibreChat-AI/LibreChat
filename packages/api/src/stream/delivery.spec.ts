import { canSendAttachment } from './delivery';

describe('canSendAttachment', () => {
  it('sends to a stream, with or without a response', () => {
    expect(canSendAttachment({ streamId: 'stream-1' })).toBe(true);
    expect(canSendAttachment({ streamId: 'stream-1', res: { headersSent: false } })).toBe(true);
  });

  it('sends to a response only once it has started', () => {
    expect(canSendAttachment({ res: { headersSent: true } })).toBe(true);
    expect(canSendAttachment({ res: { headersSent: false } })).toBe(false);
  });

  it('cannot send without a stream or a response', () => {
    expect(canSendAttachment({})).toBe(false);
    expect(canSendAttachment({ streamId: null, res: null })).toBe(false);
  });
});
