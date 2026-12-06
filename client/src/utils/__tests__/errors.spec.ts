import { getApiErrorMessage, getApiErrorAgentIds } from '../errors';

const axiosLikeError = (data: unknown): unknown => ({ response: { data } });

describe('getApiErrorMessage', () => {
  it('returns response.data.error when message is absent', () => {
    const error = axiosLikeError({ error: 'Subagents do not exist' });
    expect(getApiErrorMessage(error, 'fallback')).toBe('Subagents do not exist');
  });

  it('prefers response.data.message over response.data.error when both are strings', () => {
    const error = axiosLikeError({
      error: 'content_filter_block',
      message: 'Submitted content contains a secret. Remove it and try again.',
    });
    expect(getApiErrorMessage(error, 'fallback')).toBe(
      'Submitted content contains a secret. Remove it and try again.',
    );
  });

  it('uses response.data.message when data.error is absent', () => {
    const error = axiosLikeError({ message: 'Only a message' });
    expect(getApiErrorMessage(error, 'fallback')).toBe('Only a message');
  });

  it('extracts response.data.error.message from structured error envelopes', () => {
    const error = axiosLikeError({
      error: { code: 'not_found', message: 'Agent not found' },
    });
    expect(getApiErrorMessage(error, 'fallback')).toBe('Agent not found');
  });

  it('trims surrounding whitespace on returned messages', () => {
    const error = axiosLikeError({ error: '  Invalid request data  ' });
    expect(getApiErrorMessage(error, 'fallback')).toBe('Invalid request data');
  });

  it('falls back when there is no response (plain Error)', () => {
    expect(getApiErrorMessage(new Error('boom'), 'fallback')).toBe('fallback');
  });

  it('falls back when error is null or undefined', () => {
    expect(getApiErrorMessage(null, 'fallback')).toBe('fallback');
    expect(getApiErrorMessage(undefined, 'fallback')).toBe('fallback');
  });

  it('falls back when response.data is an array or non-object', () => {
    expect(getApiErrorMessage(axiosLikeError(['not', 'an', 'object']), 'fallback')).toBe(
      'fallback',
    );
    expect(getApiErrorMessage(axiosLikeError('plain text'), 'fallback')).toBe('fallback');
  });

  it('falls back when data.error and data.message are not strings', () => {
    const error = axiosLikeError({ error: { code: 400 }, message: 42 });
    expect(getApiErrorMessage(error, 'fallback')).toBe('fallback');
  });

  it('falls back when data.error and data.message are blank', () => {
    const error = axiosLikeError({ error: '   ', message: '  ' });
    expect(getApiErrorMessage(error, 'fallback')).toBe('fallback');
  });
});

describe('getApiErrorAgentIds', () => {
  it('returns trimmed agent_ids when it is a non-empty string array', () => {
    const error = axiosLikeError({
      error: 'Subagents do not exist',
      agent_ids: ['agent_1', ' agent_2 '],
    });
    expect(getApiErrorAgentIds(error)).toEqual(['agent_1', 'agent_2']);
  });

  it('returns undefined when agent_ids is absent', () => {
    expect(getApiErrorAgentIds(axiosLikeError({ error: 'nope' }))).toBeUndefined();
  });

  it('returns undefined when agent_ids is empty', () => {
    expect(getApiErrorAgentIds(axiosLikeError({ agent_ids: [] }))).toBeUndefined();
  });

  it('returns undefined when agent_ids contains non-strings', () => {
    expect(getApiErrorAgentIds(axiosLikeError({ agent_ids: ['agent_1', 7] }))).toBeUndefined();
  });

  it('returns undefined when agent_ids contains blank strings', () => {
    expect(getApiErrorAgentIds(axiosLikeError({ agent_ids: ['agent_1', '   '] }))).toBeUndefined();
  });

  it('returns undefined when there is no response', () => {
    expect(getApiErrorAgentIds(new Error('boom'))).toBeUndefined();
  });
});
