import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { createHash } from 'node:crypto';
import { createPrivateTextCipher } from '~/protection/private/crypto';

const audience = 'librechat-agent-run';

/**
 * Longer than any run. A background tool that outlives it still stores its result; only the
 * notice that the result is ready waits for the queue's next look.
 */
const lifetime = '24h';

/** Whose run a request from the run process belongs to, as the web process handed it over. */
export interface RunTicketClaims {
  runId: string;
  userId: string;
  tenantId?: string;
  /** How the person signed in, as `req.authStrategy` names it. */
  authStrategy?: string;
  /** The person's OpenID session. Sealed in the ticket, for whoever holds the signing secret. */
  sessionId?: string;
}

const claimsSchema: z.ZodType<RunTicketClaims> = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  authStrategy: z.string().min(1).optional(),
  sessionId: z.string().min(1).optional(),
});

/** The signing secret can have any form, and the cipher derives its own key from this one. */
const cipher = (secret: string) =>
  createPrivateTextCipher(createHash('sha256').update(secret).digest('hex'));

/** A sealed session opens only on a ticket for the same run. */
const binding = ({ runId, userId, tenantId }: RunTicketClaims) => [
  'run-ticket-session',
  runId,
  userId,
  tenantId ?? '',
];

/** Signs a ticket. The web process issues it with a run and checks it on the run's queued work. */
export function mintRunTicket(claims: RunTicketClaims, secret: string): string {
  if (!secret) throw new Error('A run ticket needs a signing secret');
  const { sessionId, ...rest } = claimsSchema.parse(claims);
  const sealed = sessionId && cipher(secret).seal(sessionId, binding(claims));
  return jwt.sign({ ...rest, ...(sealed && { sessionId: sealed }) }, secret, {
    algorithm: 'HS256',
    audience,
    expiresIn: lifetime,
  });
}

/** The run a ticket was issued for, or `null` for one that is forged, expired or malformed. */
export function readRunTicket(ticket: string, secret: string): RunTicketClaims | null {
  try {
    const parsed = claimsSchema.safeParse(
      jwt.verify(ticket, secret, { algorithms: ['HS256'], audience }),
    );
    if (!parsed.success) return null;
    const { sessionId, ...claims } = parsed.data;
    if (!sessionId) return claims;
    return { ...claims, sessionId: cipher(secret).open(sessionId, binding(claims)) };
  } catch {
    return null;
  }
}
