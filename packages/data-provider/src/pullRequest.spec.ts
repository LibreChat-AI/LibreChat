import { conversationPullRequest } from './api-endpoints';

describe('conversation pull request contract', () => {
  it('builds the endpoint under the conversation', () => {
    expect(conversationPullRequest('abc-123')).toBe('/api/convos/abc-123/pull-request');
  });

  it('encodes a conversation id so it cannot change the path or query', () => {
    const endpoint = conversationPullRequest('a/b?c=d#e');
    expect(endpoint).toBe('/api/convos/a%2Fb%3Fc%3Dd%23e/pull-request');
    expect(endpoint).not.toContain('?');
    expect(endpoint).not.toContain('#');
  });
});
