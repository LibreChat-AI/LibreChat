import { ViolationTypes } from 'librechat-data-provider';
import { denyResume, isResumeRequest, resumeDenialStatus } from './resume';

const req = (method, originalUrl) => ({ method, originalUrl });
const createRes = () => ({ status: jest.fn().mockReturnThis(), json: jest.fn() });

describe('isResumeRequest', () => {
  it('matches the resume path on POST, ignoring query and trailing slashes', () => {
    expect(isResumeRequest(req('POST', '/api/agents/chat/resume'))).toBe(true);
    expect(isResumeRequest(req('POST', '/api/agents/chat/resume?generationProtocolVersion=2'))).toBe(
      true,
    );
    expect(isResumeRequest(req('POST', '/api/agents/chat/resume/'))).toBe(true);
  });

  it('does not match other methods or paths', () => {
    expect(isResumeRequest(req('GET', '/api/agents/chat/resume'))).toBe(false);
    expect(isResumeRequest(req('POST', '/api/agents/chat'))).toBe(false);
    expect(isResumeRequest(req('POST', '/api/agents/chat/resume-other'))).toBe(false);
  });
});

describe('resumeDenialStatus', () => {
  it('answers a message limit with 429 and every other denial with 403', () => {
    expect(resumeDenialStatus({ type: ViolationTypes.MESSAGE_LIMIT })).toBe(429);
    expect(resumeDenialStatus({ type: ViolationTypes.BAN })).toBe(403);
    expect(resumeDenialStatus({})).toBe(403);
    expect(resumeDenialStatus('Not allowed')).toBe(403);
    expect(resumeDenialStatus(null)).toBe(403);
  });
});

describe('denyResume', () => {
  it('answers a resume with the status and message instead of streaming', () => {
    const res = createRes();
    const handled = denyResume(
      req('POST', '/api/agents/chat/resume'),
      res,
      { type: ViolationTypes.MESSAGE_LIMIT },
      '{"type":"message_limit"}',
    );
    expect(handled).toBe(true);
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({ message: '{"type":"message_limit"}' });
  });

  it('leaves non-resume requests to the caller', () => {
    const res = createRes();
    expect(denyResume(req('POST', '/api/agents/chat'), res, undefined, 'no')).toBe(false);
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});
