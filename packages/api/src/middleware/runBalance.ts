import { isBalanceRefillDue } from 'librechat-data-provider';
import type { AppConfig, IBalance } from '@librechat/data-schemas';
import type { AppConfigUserLike, GetAppConfigOptions } from '../app/service';
import type { BalanceAgentLookup } from '../agents/a2a/context';
import type { BalanceUpdateFields } from '../types/balance';
import { getAppConfigOptionsFromUser } from '../app/service';
import { isUnbilledA2AAgent } from '../agents/a2a/context';
import { buildBalanceUpdateFields } from './balance';
import { getBalanceConfig } from '../app/config';

export interface RunBalanceStore {
  /** Reads the balance record together with the credits unexpired in-flight reservations hold. */
  findBalance: (userId: string, options?: { applyReset?: boolean }) => Promise<IBalance | null>;
  /**
   * Upserts a balance record. `setOnInsert` carries fields that must ONLY apply to a
   * document this call creates — chiefly the starting credit — so a record created by a
   * concurrent charge is never overwritten with a fresh balance.
   */
  upsertBalance: (
    userId: string,
    update: { set: Partial<BalanceUpdateFields>; setOnInsert: Partial<BalanceUpdateFields> },
  ) => Promise<IBalance | null>;
  /**
   * Compare-and-set initialization for an EXISTING balance whose `tokenCredits` is still
   * null. Writes the starting credit (and any refill-config sync) only while
   * `{ user, tokenCredits: null }` still matches — never an upsert — so a concurrent
   * initializer/charge that already set credits between the read and this write is not
   * clobbered. Returns the winning document, or `null` when the CAS did not match (the
   * caller re-reads the winner rather than restoring credits).
   */
  initializeNullBalance: (
    userId: string,
    update: { tokenCredits: number; sync: Partial<BalanceUpdateFields> },
  ) => Promise<IBalance | null>;
}

type BalanceProjection = Partial<
  Pick<IBalance, 'tokenCredits' | 'reservedCredits'> & Parameters<typeof isBalanceRefillDue>[0]
>;

function outOfBalance(
  record: BalanceProjection | null,
  autoRefill: boolean,
  reserved = record?.reservedCredits ?? 0,
  projectReset = false,
): boolean {
  const due =
    autoRefill &&
    record?.autoRefillEnabled === true &&
    isBalanceRefillDue({ ...record, autoRefillEnabled: true }, new Date());
  if (projectReset && due && record?.refillMode === 'reset')
    return (record.refillAmount ?? 0) <= reserved;
  return (record?.tokenCredits ?? 0) <= reserved && !due;
}

type BalanceOwner = AppConfigUserLike & { id: string };
type BalanceCheck = (user: BalanceOwner, agentId?: string) => Promise<boolean>;

type RunBalanceReader = Pick<RunBalanceStore, 'findBalance'> & {
  getAppConfig: (options?: GetAppConfigOptions) => Promise<AppConfig | undefined>;
  getAgent?: BalanceAgentLookup;
};

/** Event workers project initialization and refill; chat remains responsible for applying them. */
export function createRunBalanceCheck(deps: RunBalanceReader & RunBalanceStore): BalanceCheck;
export function createRunBalanceCheck(
  deps: RunBalanceReader,
  options: { readOnly: true },
): BalanceCheck;
export function createRunBalanceCheck(
  deps: RunBalanceReader | (RunBalanceReader & RunBalanceStore),
  options?: { readOnly: true },
): BalanceCheck {
  const writer = !options && 'upsertBalance' in deps ? deps : undefined;
  return async (user, agentId) => {
    const appConfig = await deps.getAppConfig({
      ...getAppConfigOptionsFromUser(user),
      ...(options?.readOnly && { failClosed: true }),
    });
    const balanceConfig = getBalanceConfig(appConfig);
    if (balanceConfig?.enabled !== true) {
      return false;
    }
    if (await isUnbilledA2AAgent(agentId, appConfig, deps.getAgent)) {
      return false;
    }
    let record = await deps.findBalance(user.id, { applyReset: false });
    if (!writer) {
      const projected =
        balanceConfig.startBalance == null
          ? record
          : { ...record, ...buildBalanceUpdateFields(balanceConfig, record, user.id) };
      return outOfBalance(projected, balanceConfig.autoRefillEnabled === true, undefined, true);
    }
    // Credits in-flight requests hold are unavailable to this fire as well: the chat
    // balance check admits against the unreserved amount. Taken from this read because
    // the initialization/sync writes below return the record without the total.
    let reservedCredits = record?.reservedCredits ?? 0;
    // Initialize/sync the record exactly as the chat's balance middleware would,
    // so a new user's startBalance is applied before we read it (avoids skipping
    // a schedule that an interactive chat would have allowed).
    if (balanceConfig.startBalance != null) {
      const updateFields = buildBalanceUpdateFields(balanceConfig, record, user.id);
      if (Object.keys(updateFields).length > 0) {
        // The read above and every write below are separate statements, and the credit
        // field is an INITIALIZATION value: a concurrent charge that set-and-spent the
        // record in between must never be handed back its starting balance. Each case
        // fences the credit write so it can only create, never restore, credits. The
        // refill-config fields are a genuine sync and never carry a credit.
        const {
          user: initUser,
          tokenCredits,
          allotment,
          allottedAt,
          lastRefill,
          ...syncFields
        } = updateFields;
        // The grant tuple is written only with the credit, so a racing creator keeps its period.
        const grant = { allotment, allottedAt, lastRefill };
        if (record == null) {
          // ABSENT record: upsert. The credit rides `$setOnInsert` so a document created
          // by a concurrent charge keeps its charged balance; the refill-config sync is
          // a legitimate `$set`.
          record = await writer.upsertBalance(user.id, {
            set: syncFields,
            setOnInsert: {
              ...(initUser != null ? { user: initUser } : {}),
              ...(tokenCredits != null ? { tokenCredits, ...grant } : {}),
            },
          });
        } else if (tokenCredits != null) {
          // EXISTING record with a null credit: a blind `$set` would restore credits a
          // concurrent initializer/charge already set and spent between the read and
          // here. Initialize under a `{ tokenCredits: null }` CAS; on a miss re-read the
          // winner's balance instead of overwriting it.
          // The allotment rides the CAS so it is written only with the credit it describes.
          const initialized = await writer.initializeNullBalance(user.id, {
            tokenCredits,
            sync: { ...syncFields, ...grant },
          });
          record =
            initialized ?? (await deps.findBalance(user.id, { applyReset: false })) ?? record;
        } else if (Object.keys(syncFields).length > 0) {
          // EXISTING record with a real credit: only refill-config sync remains, which
          // never touches `tokenCredits` and is safe to `$set` directly.
          record = await writer.upsertBalance(user.id, { set: syncFields, setOnInsert: {} });
        }
      }
    }
    if (
      balanceConfig.autoRefillEnabled === true &&
      record?.refillMode === 'reset' &&
      isBalanceRefillDue(record, new Date())
    ) {
      record = await deps.findBalance(user.id, { applyReset: true });
      reservedCredits = record?.reservedCredits ?? 0;
    }
    return outOfBalance(record, balanceConfig.autoRefillEnabled === true, reservedCredits);
  };
}
