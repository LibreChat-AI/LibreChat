import { z } from 'zod';
import { randomBytes } from 'node:crypto';
import { removeNullishValues } from 'librechat-data-provider';
import { logger, tenantStorage } from '@librechat/data-schemas';
import type {
  AllMethods,
  RemoteCharges,
  RemoteTransaction,
  BalanceReservationResult,
} from '@librechat/data-schemas';
import type { Router } from 'express';
import type { RunHostSettings } from './settings';
import type { RunTicket } from './ticket';
import { getBalanceTerms } from '~/middleware/checkBalance';
import { getRecoveryTicket, getRunTicket } from './context';
import { getSafeErrorMetadata } from '~/utils/errors';
import { readRunTicket } from './ticket';

/** Where the web process writes what a run costs. */
export const RUN_CHARGE_PATH = '/api/agents/host/charge';

/** Pauses between tries. The last one repeats. */
const PAUSES_MS: readonly number[] = [250, 500, 1_000, 2_000, 4_000, 5_000];

/** The most that `chargeAwayMs` and `chargeFailedMs` can be. */
const MAX_RETRY_MS = 300_000;

/** For a debit that arrived in time and waited in the web process. */
const RETRY_MARGIN_MS = 60_000;

/**
 * How long after its first try a charge may arrive again. The run process may be an earlier release,
 * which makes eight tries that can each run out, or have started with other settings than this one.
 */
function retryWindow(queueTimeoutMs: number): number {
  return MAX_RETRY_MS + 8 * queueTimeoutMs + RETRY_MARGIN_MS;
}

/** For a charge that only begins when the process has to exit soon. */
const LAST_TRY_MS = 2_000;

/** Ends early when `signal` aborts. */
const wait = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    const end = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', end);
      resolve();
    };
    const timer = setTimeout(end, ms);
    signal.addEventListener('abort', end);
  });

const spent = z.number().nonpositive();
const credits = z.number().nonnegative();
const id = z.string().min(1).max(100);

/** Only ever spends: a run can record nothing that adds credits. */
const transactionSchema: z.ZodType<RemoteTransaction> = z.object({
  _id: z.string().regex(/^[0-9a-f]{24}$/),
  tokenType: z.enum(['prompt', 'completion']),
  conversationId: z.string().optional(),
  agentId: z
    .string()
    .regex(/^agent_[a-zA-Z0-9_-]+$/)
    .optional()
    .catch(undefined),
  messageId: z.string().optional(),
  model: z.string().optional(),
  context: z.string().optional(),
  valueKey: z.string().optional(),
  keyId: z.string().optional(),
  rate: z.number().nonnegative().optional(),
  rawAmount: spent.optional(),
  tokenValue: spent.optional(),
  inputTokens: spent.optional(),
  writeTokens: spent.optional(),
  write1hTokens: spent.optional(),
  write12hTokens: spent.optional(),
  readTokens: spent.optional(),
});

const chargeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('record'), docs: z.array(transactionSchema).min(1) }),
  z.object({ kind: z.literal('debit'), debitId: id, credits, holdId: id.optional() }),
  z.object({
    kind: z.literal('reserve'),
    /** Empty where a balance is only read: that applies a refill that is due, and holds nothing. */
    reservationId: z.string().max(100),
    amount: credits,
    expiresAt: z.coerce.date(),
  }),
  z.object({ kind: z.literal('renew'), reservationId: id, expiresAt: z.coerce.date() }),
  z.object({
    kind: z.literal('take'),
    reservationId: id,
    nextId: id,
    expiresAt: z.coerce.date(),
  }),
  z.object({ kind: z.literal('release'), reservationId: id, amount: credits }),
]);
type Charge = z.infer<typeof chargeSchema>;

const requestSchema = z.object({ ticket: z.string(), user: id, charge: chargeSchema });

const debitedSchema = z.object({ left: z.number(), held: z.number().optional() });
const takenSchema = z.object({ taken: z.boolean() });
const reservedSchema: z.ZodType<{ reservation: BalanceReservationResult | null }> = z.object({
  reservation: z.object({ reserved: z.boolean(), balance: z.number() }).nullable(),
});

/** The web process did not confirm a charge. */
export class RunChargeError extends Error {
  constructor(readonly status?: number) {
    super(`The web process did not confirm a charge (${status ?? 'no answer'})`);
    this.name = 'RunChargeError';
  }
}

/**
 * The run process's side. Every charge carries an id that the web process writes once, so one
 * whose answer was lost is sent again. After the last try its amounts are in the log.
 */
export function createRunCharges(
  {
    web,
    queueTimeoutMs,
    chargeAwayMs,
    chargeFailedMs,
  }: Pick<RunHostSettings, 'web' | 'queueTimeoutMs' | 'chargeAwayMs' | 'chargeFailedMs'>,
  /** Aborts when this process has to exit soon. A charge that waits then is logged, a new one is tried once. */
  exiting: AbortSignal,
  pauses: readonly number[] = PAUSES_MS,
): RemoteCharges {
  async function send(body: string): Promise<unknown> {
    let response: globalThis.Response;
    try {
      response = await fetch(new URL(RUN_CHARGE_PATH, web.url), {
        method: 'POST',
        redirect: 'error',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${web.token}` },
        body,
        signal: exiting.aborted
          ? AbortSignal.timeout(LAST_TRY_MS)
          : AbortSignal.any([exiting, AbortSignal.timeout(queueTimeoutMs)]),
      });
      if (response.ok) return await response.json();
    } catch {
      throw new RunChargeError();
    }
    throw new RunChargeError(response.status);
  }

  async function ask(user: string, charge: Charge, again = true): Promise<unknown> {
    const ticket = charge.kind === 'release' ? getRecoveryTicket() : getRunTicket();
    if (!ticket) throw new Error('Only a run can be charged from this process');
    const body = JSON.stringify({ ticket, user, charge });
    const started = Date.now();
    for (let tries = 0; ; tries++) {
      try {
        return await send(body);
      } catch (error) {
        if (!(error instanceof RunChargeError)) throw error;
        const { status } = error;
        const pause = pauses[Math.min(tries, pauses.length - 1)];
        const left = started + (status === 500 ? chargeFailedMs : chargeAwayMs) - Date.now();
        const retried = again && (status == null || status >= 500) && pause < left;
        if (retried && !exiting.aborted) await wait(pause, exiting);
        if (retried && !exiting.aborted) continue;
        logger.error('[agent host] A charge was not confirmed', {
          user,
          status,
          charge,
        });
        throw error;
      }
    }
  }

  return {
    record: async (user, docs) => {
      const kept = docs.map((doc) => transactionSchema.parse(removeNullishValues(doc)));
      await ask(user, { kind: 'record', docs: kept });
    },
    debit: async (user, amount, holdId) => {
      const { left, held } = debitedSchema.parse(
        await ask(user, {
          kind: 'debit',
          debitId: randomBytes(12).toString('base64url'),
          credits: amount,
          holdId,
        }),
      );
      return { tokenCredits: left, held };
    },
    reserve: async ({ user, ...request }) =>
      reservedSchema.parse(await ask(user, { kind: 'reserve', ...request })).reservation,
    /** Whoever renews tries again on their own. */
    renew: async ({ user, ...renewal }) => {
      await ask(user, { kind: 'renew', ...renewal }, false);
    },
    take: async ({ user, ...transfer }) =>
      takenSchema.parse(await ask(user, { kind: 'take', ...transfer })).taken,
    release: async ({ user, ...release }) => {
      await ask(user, { kind: 'release', ...release });
    },
  };
}

/** Where charges are written: here, or by the web process once `use` was called. */
export interface RunChargeSwitch {
  use: (charges: RemoteCharges) => void;
  charges: () => RemoteCharges | undefined;
}

export function createRunChargeSwitch(): RunChargeSwitch {
  let remote: RemoteCharges | undefined;
  return {
    use: (charges) => {
      remote = charges;
    },
    charges: () => remote,
  };
}

export interface RunChargeDependencies {
  db: Pick<
    AllMethods,
    | 'updateBalance'
    | 'reserveBalance'
    | 'bulkInsertTransactions'
    | 'takeBalanceReservation'
    | 'renewBalanceReservation'
    | 'releaseBalanceReservation'
  >;
}

/**
 * The web side. Only the run's own user is charged. Start balance and refills come from the
 * ticket, which this process signed, so a run can spend credits and never add any. A charge can follow the end
 * of its run and of its user's access, so neither is asked: what was spent is still owed.
 */
export function addRunChargeCalls(
  router: Router,
  signingSecret: () => string,
  /** `endpoints.agents.host.queueTimeoutMs`, once the settings were read. */
  queueTimeoutMs: () => number,
  { db }: RunChargeDependencies,
): void {
  async function write(run: RunTicket, charge: Charge): Promise<object> {
    const { userId: user, balance, signIn } = run;
    switch (charge.kind) {
      case 'record': {
        /** The ticket's key wins. Other API key runs name theirs: a key that is not bound, one whose owner has no OpenID sign-in, and events that a key started. */
        const owner = { user, ...(signIn?.kind === 'key' && { keyId: signIn.keyId }) };
        await db.bulkInsertTransactions(charge.docs.map((doc) => ({ ...doc, ...owner })));
        return {};
      }
      case 'debit': {
        const { tokenCredits, held } = await db.updateBalance({
          user,
          balanceConfig: balance,
          debit: {
            id: charge.debitId,
            until: new Date(Date.now() + retryWindow(queueTimeoutMs())),
          },
          incrementValue: -charge.credits,
          holdId: charge.holdId,
        });
        return { left: tokenCredits, held };
      }
      case 'reserve': {
        const { kind: _kind, ...request } = charge;
        const terms = getBalanceTerms(user, balance);
        return { reservation: await db.reserveBalance({ user, ...request, ...terms }) };
      }
      case 'renew':
        await db.renewBalanceReservation({ user, ...charge });
        return {};
      case 'take':
        return { taken: await db.takeBalanceReservation({ user, ...charge }) };
      case 'release':
        await db.releaseBalanceReservation({ user, ...charge });
        return {};
    }
  }

  router.post('/charge', async (req, res) => {
    const parsed = requestSchema.safeParse(req.body);
    if (!parsed.success) {
      return void res.status(400).json({ error: { code: 'invalid_run_charge' } });
    }
    const { ticket, user, charge } = parsed.data;
    const run = readRunTicket(
      ticket,
      signingSecret(),
      charge.kind === 'release' ? 'release' : undefined,
    );
    if (run?.userId !== user) {
      return void res.status(403).json({ error: { code: 'invalid_run_ticket' } });
    }
    const { userId, tenantId } = run;
    try {
      res.json(await tenantStorage.run({ tenantId, userId }, async () => write(run, charge)));
    } catch (error) {
      logger.error('[agent host] A run was not charged', {
        kind: charge.kind,
        runId: run.runId,
        ...getSafeErrorMetadata(error),
      });
      res.status(500).json({ error: { code: 'run_not_charged' } });
    }
  });
}
