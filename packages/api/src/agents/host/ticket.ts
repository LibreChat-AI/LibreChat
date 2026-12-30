import { z } from 'zod';
import jwt from 'jsonwebtoken';
import { createHash, randomUUID } from 'node:crypto';
import { BALANCE_REFILL_MODES, REFILL_INTERVAL_UNITS } from 'librechat-data-provider';
import type { BalanceConfig } from '@librechat/data-schemas';
import type { BackgroundSignInTokens as OpenIDTokens } from '~/auth/background/service';
import type { EventRow } from './context';
import { createPrivateTextCipher } from '~/protection/private/crypto';

const audience = 'librechat-agent-run';
const recovery = { queue: 'librechat-agent-queue', release: 'librechat-agent-release' };

/**
 * Longer than any run. A background tool that outlives it still stores its result; only the
 * notice that the result is ready waits for the queue's next look.
 */
export const RUN_TICKET_LIFETIME_MS: number = 24 * 60 * 60 * 1000;

/** The OpenID sign-in of the person who sent a chat turn. It never holds a refresh token. */
export interface PersonSignIn {
  /** Their browser session, which has the current tokens. */
  session?: {
    id: string;
    /** When its record lapses if they do nothing more, in milliseconds since 1970. */
    lapsesAt?: number;
  };
  /**
   * The tokens the turn arrived with: for a request without a session, and for a run that goes on
   * after the session's record has lapsed.
   */
  tokens?: OpenIDTokens;
}

/**
 * Where the tokens of a run's user come from, as the web process saw it when it signed them in:
 * a key whose runs may carry the stored sign-in, a key that has to be read to tell, the token
 * the caller sent, known by its digest, or the sign-in of the person at the browser. A turn of the
 * server's own trigger may carry the stored one, as an automation or a channel message.
 */
export type RunSignIn =
  | { kind: 'apiKey' }
  | { kind: 'key'; keyId: string }
  | { kind: 'caller'; digest: string }
  | { kind: 'person'; person: PersonSignIn }
  | { kind: 'automations' }
  | { kind: 'channels' };

/** How a balance starts and refills, which decides what a charge finds there. */
export type RunBalanceTerms = Omit<BalanceConfig, 'reservationTtlMs'>;

/** Whose run a request from the run process belongs to, as the web process handed it over. */
export interface RunTicketClaims {
  runId: string;
  userId: string;
  tenantId?: string;
  /** How the user signed in, as `req.authStrategy` names it. The sandbox is told. */
  authStrategy?: string;
  /** Absent where the run has no tokens to ask for. A person's is sealed in the ticket. */
  signIn?: RunSignIn;
  /** The address they called from, for a ban. Absent for a run nobody at an address asked for. */
  ip?: string;
  /** A chat turn, answered as soon as it has begun, so the answer names what it began. */
  turn?: true;
  /** A queued response, stored as `runId`. */
  queued?: true;
  /** The event run this turn starts or resumes, whose answer the web process posts back. */
  event?: EventRow;
  /**
   * The balance settings the run starts with. They are signed here because a run may not say
   * itself what is granted to its user. Absent where balances are off.
   */
  balance?: RunBalanceTerms;
  /** Digests of what the person approved for later calls as they let the run go on. */
  approved?: string[];
}

/** A ticket as it was read. `ticketId` tells two hand-overs of one run apart. */
export interface RunTicket extends RunTicketClaims {
  ticketId: string;
  /** In milliseconds since 1970. */
  issuedAt: number;
}

const tokensSchema: z.ZodType<OpenIDTokens> = z.object({
  access_token: z.string().min(1),
  id_token: z.string().optional(),
  expires_at: z.number().optional(),
});

const personSchema: z.ZodType<PersonSignIn> = z.object({
  session: z.object({ id: z.string().min(1), lapsesAt: z.number().optional() }).optional(),
  tokens: tokensSchema.optional(),
});

const balanceSchema: z.ZodType<RunBalanceTerms> = z.object({
  enabled: z.boolean().optional(),
  startBalance: z.number().optional(),
  autoRefillEnabled: z.boolean().optional(),
  refillIntervalValue: z.number().optional(),
  refillIntervalUnit: z.enum(REFILL_INTERVAL_UNITS).optional(),
  refillAmount: z.number().optional(),
  refillMode: z.enum(BALANCE_REFILL_MODES).optional(),
  refillAnchor: z.string().optional(),
});

/** As it is signed: what a person's sign-in says is only for the holder of the signing secret. */
const claimsSchema = z.object({
  runId: z.string().min(1),
  userId: z.string().min(1),
  tenantId: z.string().min(1).optional(),
  authStrategy: z.string().min(1).optional(),
  signIn: z
    .discriminatedUnion('kind', [
      z.object({ kind: z.literal('apiKey') }),
      z.object({ kind: z.literal('key'), keyId: z.string().min(1) }),
      z.object({ kind: z.literal('caller'), digest: z.string().min(1) }),
      z.object({ kind: z.literal('person'), sealed: z.string().min(1) }),
      z.object({ kind: z.literal('automations') }),
      z.object({ kind: z.literal('channels') }),
    ])
    .optional(),
  ip: z.string().min(1).optional(),
  turn: z.literal(true).optional(),
  queued: z.literal(true).optional(),
  event: z
    .object({ subscription: z.string().min(1), key: z.string().min(1), occurredAt: z.number() })
    .optional(),
  balance: balanceSchema.optional(),
  approved: z.array(z.string().min(1)).optional(),
});

/** The signing secret can have any form, and the cipher derives its own key from this one. */
const cipher = (secret: string) =>
  createPrivateTextCipher(createHash('sha256').update(secret).digest('hex'));

/** A sealed sign-in opens only on a ticket for the same run. */
const binding = ({ runId, userId, tenantId }: Omit<RunTicketClaims, 'signIn'>) => [
  'run-ticket-person',
  runId,
  userId,
  tenantId ?? '',
];

export const digestToken = (token: string): string =>
  createHash('sha256').update(token).digest('base64url');

/** Signs a ticket. The web process issues it with a run and checks it on the run's requests. */
export function mintRunTicket(
  claims: RunTicketClaims,
  secret: string,
): { ticket: string; ticketId: string } {
  if (!secret) throw new Error('A run ticket needs a signing secret');
  const { signIn, userId, tenantId, runId } = claims;
  // A generation stores only its handover ID. Give that ID its own signature so another
  // process can queue follow-ups or release an outstanding hold after the run ends.
  const ticketId =
    claims.turn || claims.queued
      ? jwt.sign({ runId, userId, tenantId }, secret, {
          algorithm: 'HS256',
          audience: claims.queued ? recovery.release : recovery.queue,
          jwtid: randomUUID(),
          expiresIn: RUN_TICKET_LIFETIME_MS / 1000,
        })
      : randomUUID();
  const sealed =
    signIn?.kind === 'person'
      ? {
          kind: signIn.kind,
          sealed: cipher(secret).seal(JSON.stringify(signIn.person), binding(claims)),
        }
      : signIn;
  const ticket = jwt.sign(claimsSchema.parse({ ...claims, signIn: sealed }), secret, {
    algorithm: 'HS256',
    audience,
    jwtid: ticketId,
    expiresIn: RUN_TICKET_LIFETIME_MS / 1000,
  });
  return { ticket, ticketId };
}

/** The run a ticket was issued for, or `null` for one that is forged, expired or malformed. */
export function readRunTicket(
  ticket: string,
  secret: string,
  purpose?: keyof typeof recovery,
): RunTicket | null {
  try {
    const payload = jwt.verify(ticket, secret, {
      algorithms: ['HS256'],
      audience: purpose ? [audience, recovery[purpose]] : audience,
    });
    const parsed = claimsSchema.safeParse(payload);
    if (!parsed.success || typeof payload === 'string') return null;
    const { jti: ticketId, iat } = payload;
    if (!ticketId || !iat) return null;
    const { signIn, ...claims } = parsed.data;
    const run = { ...claims, ticketId, issuedAt: iat * 1000 };
    if (signIn?.kind !== 'person') return { ...run, ...(signIn && { signIn }) };
    const text = cipher(secret).open(signIn.sealed, binding(claims));
    const person = personSchema.parse(JSON.parse(text));
    return { ...run, signIn: { kind: signIn.kind, person } };
  } catch {
    return null;
  }
}
