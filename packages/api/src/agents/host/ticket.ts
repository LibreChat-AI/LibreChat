import { z } from 'zod';
import jwt from 'jsonwebtoken';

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
}

const claimsSchema: z.ZodType<RunTicketClaims> = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
});

/** Signs a ticket. The web process issues it with a run and checks it on the run's queued work. */
export function mintRunTicket(claims: RunTicketClaims, secret: string): string {
  if (!secret) throw new Error('A run ticket needs a signing secret');
  return jwt.sign(claimsSchema.parse(claims), secret, {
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
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
