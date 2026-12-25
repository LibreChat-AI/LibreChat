import type { Model, Mongoose, QueryFilter } from 'mongoose';
import type { IAgentTriggerDelivery } from '~/types/triggerDelivery';
import { tenantRows } from '~/models/plugins/tenantIsolation';
import { runAsSystem } from '~/config/tenantContext';
import logger from '~/config/winston';

/** Why runs that wait for a place will not start: what they were to run under is gone. */
type Reason = 'START_CHANGED' | 'START_OFF' | 'START_DENIED' | 'API_KEY_GONE';

/** Whose waiting runs end: those of one trigger or API key, or every one for some agents. */
type Scope =
  | {
      user: string;
      source: string;
      /** Runs queued for this revision or later still start. */ before?: number;
    }
  | { agentIds: string[]; tenantId?: string | null };

/**
 * Ends the runs that wait for a free place and can no longer start, so that they give up their
 * part of the line at once. A run that waits was turned away without starting, so its failure is
 * definite; the queue then settles it like any other final failure. One that is being tried, or
 * that this misses, is refused when it is tried. The change it follows stands either way.
 */
export async function endWaitingRuns(
  mongoose: Mongoose,
  scope: Scope,
  code: Reason,
): Promise<void> {
  const Delivery = mongoose.models.AgentTriggerDelivery as Model<IAgentTriggerDelivery>;
  const now = new Date();
  const whose: QueryFilter<IAgentTriggerDelivery> =
    'agentIds' in scope
      ? { 'envelope.target.agentId': { $in: scope.agentIds }, ...tenantRows(scope.tenantId) }
      : {
          user: scope.user,
          'envelope.event.source.id': scope.source,
          /* Not a plain "less than": a run queued without a revision is an older one. */
          ...(scope.before != null && {
            'envelope.run.metadata.revision': { $not: { $gte: scope.before } },
            'envelope.event.payload.subscriptionRevision': { $not: { $gte: scope.before } },
          }),
        };
  try {
    await runAsSystem(async () =>
      Delivery.updateMany(
        { ...whose, status: 'pending', 'wait.parkedUntil': { $gt: now } },
        {
          $set: {
            availableAt: now,
            lastError: {
              code,
              message: 'What the run was to start under changed while it waited',
              certainty: 'definite',
              retryable: false,
              attemptedAt: now,
            },
          },
          $unset: { 'wait.parkedUntil': 1 },
        },
      ),
    );
  } catch (error) {
    logger.warn('[agent-triggers] waiting runs were left to be refused when they are tried', {
      code,
      error: error instanceof Error ? error.name : 'unknown',
    });
  }
}
