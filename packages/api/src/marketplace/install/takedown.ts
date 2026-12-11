import { logger } from '@librechat/data-schemas';
import { ResourceType, getMarketplaceConfig } from 'librechat-data-provider';
import type { AllMethods } from '@librechat/data-schemas';
import type { TakedownStepHandler } from '../moderation/jobs';
import { getSafeErrorMetadata } from '~/utils/errors';

type Methods = Pick<
  AllMethods,
  'listInstallsAfter' | 'disableListingCopies' | 'setInstallsDisabled'
>;

/** The resource types whose copies carry a `marketplace.disabled` flag the runtime reads. */
const FLAGGED: ResourceType[] = [ResourceType.PROMPTGROUP, ResourceType.SKILL, ResourceType.AGENT];

const leaseLost = () => Object.assign(new Error('Takedown lease lost'), { code: 'lease_lost' });

/**
 * The `copies` and `installs` takedown steps. Without `disableCopies` both leave the copies and
 * their installs alone: the copies stay, with a banner the UI shows. With it, `copies` flags
 * every copy of the listing disabled, found by the copy's own `marketplace.listingId` (so a copy
 * kept after an uninstall is reached), and `installs` then moves the install rows to `disabled`.
 * Each walks by `_id`, `batchSize` rows at a time, and saves its cursor per batch, so a retry resumes instead of starting over.
 */
export function createCopyTakedownSteps(
  db: Methods,
  batchSize: number = getMarketplaceConfig().takedown.batchSize,
  /** Called for each prompt copy just flagged disabled, so caches of its content can be cleared. */
  onPromptDisabled?: (groupId: string) => Promise<unknown>,
): Record<'copies' | 'installs', TakedownStepHandler> {
  const copies: TakedownStepHandler = async ({ listingId, disableCopies, cursor, save }) => {
    if (!disableCopies) {
      return;
    }
    const [resumeType, resumeAfter] = cursor ? cursor.split(':') : [];
    const start = Math.max(FLAGGED.indexOf(resumeType as ResourceType), 0);
    for (let i = start; i < FLAGGED.length; i += 1) {
      const targetType = FLAGGED[i];
      let after = i === start && resumeAfter ? resumeAfter : undefined;
      for (;;) {
        const batch = await db.disableListingCopies({
          listingId,
          targetType,
          after,
          limit: batchSize,
        });
        if (!batch) {
          break;
        }
        after = batch.last;
        if (targetType === ResourceType.PROMPTGROUP && onPromptDisabled) {
          /** A cache that stays stale is also guarded at read time, so a failed clear does not fail the step. */
          await Promise.all(
            batch.ids.map((groupId) =>
              onPromptDisabled(groupId).catch((error: unknown) =>
                logger.warn(
                  '[marketplace] linked prompt cache clear failed',
                  getSafeErrorMetadata(error),
                ),
              ),
            ),
          );
        }
        if (!(await save(`${targetType}:${after}`))) {
          throw leaseLost();
        }
      }
    }
  };

  const installs: TakedownStepHandler = async ({ listingId, disableCopies, cursor, save }) => {
    if (!disableCopies) {
      return;
    }
    let after = cursor;
    for (;;) {
      const rows = await db.listInstallsAfter({ listingId, after, limit: batchSize });
      if (rows.length === 0) {
        return;
      }
      await db.setInstallsDisabled(
        rows.filter((row) => FLAGGED.includes(row.targetType)).map((row) => row._id),
      );
      after = rows[rows.length - 1]._id.toString();
      if (!(await save(after))) {
        throw leaseLost();
      }
    }
  };

  return { copies, installs };
}
