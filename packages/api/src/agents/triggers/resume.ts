import { ViolationTypes } from 'librechat-data-provider';
import type { Request, Response } from 'express';

/** The path a paused agent run resumes on. */
const RESUME_PATH = '/api/agents/chat/resume';

/** A denial as middleware receives it: a message, or a violation object carrying its type. */
export type Denial = string | { type?: string } | null | undefined;

type ResumeRequest = Pick<Request, 'method' | 'originalUrl'>;

/**
 * Whether this is a HITL resume request, which expects a JSON acknowledgement
 * rather than an event stream.
 */
export function isResumeRequest(req: ResumeRequest): boolean {
  if (req.method !== 'POST') {
    return false;
  }
  const pathname = req.originalUrl?.split('?')[0]?.replace(/\/+$/, '');
  return pathname === RESUME_PATH;
}

/**
 * Status a refused resume is answered with: `429` for a message limit, `403` otherwise,
 * so the client does not read the refusal as an acceptance of the answer it sent.
 */
export function resumeDenialStatus(denial: Denial): 403 | 429 {
  const type = typeof denial === 'object' && denial !== null ? denial.type : undefined;
  return type === ViolationTypes.MESSAGE_LIMIT ? 429 : 403;
}

/**
 * Rejects a resume request with a status and the rendered denial message, and
 * reports whether the request was a resume the caller should stop handling.
 */
export function denyResume(
  req: ResumeRequest,
  res: Pick<Response, 'status' | 'json'>,
  denial: Denial,
  message: string,
): boolean {
  if (!isResumeRequest(req)) {
    return false;
  }
  res.status(resumeDenialStatus(denial)).json({ message });
  return true;
}
