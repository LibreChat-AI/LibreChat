import type { ScheduleHost, ScheduleInput } from '~/schedules/authorization/subject';
import type { HostUpstreamTokenProviderResolver } from '~/schedules/mcp';
import type { UpstreamTokenProviderResolver } from '~/mcp/oauth/obo';
import type { ExecutionContext } from '~/agents/authority/context';
import type { SubscriptionInput } from '~/agents/events/subject';
import type { ScheduledMCPBearerHost } from '~/schedules/bearer';
import type { KeyInput } from '~/apiKeys/grants';
import { retainScheduleMCPCompletion } from '~/schedules/authorization/continuation';
import { createScheduleUpstreamTokenProviderResolver } from '~/schedules/mcp';
import { initializeWithScheduledMCPBearer } from '~/schedules/bearer';
import { scheduleSubject } from '~/schedules/authorization/subject';
import { initializeWithAuthority } from '~/agents/authority/host';
import { subscriptionSubject } from '~/agents/events/subject';
import { getMCPRequestContext } from '~/mcp/request';
import { keySubject } from '~/apiKeys/grants';
import { readChatTurnState } from './state';

type BearerInput = Parameters<typeof initializeWithScheduledMCPBearer>[0];

/** The request of a web chat run, as its grant and its sign-in read it. */
export type GrantRequest = ScheduleInput['req'] &
  KeyInput['req'] &
  SubscriptionInput['req'] &
  BearerInput['req'] &
  Parameters<typeof createScheduleUpstreamTokenProviderResolver>[0];

export interface GrantRun {
  req: GrantRequest;
  signal?: AbortSignal;
  executionContext?: ExecutionContext;
  /** What the saved job of a resumed run carries. */
  restoredJob?: ScheduleInput['restoredJob'];
  /** Tool calls the owner approved in the request that resumes this run. */
  approvedToolCalls?: readonly string[];
  jobCreatedAt?: number;
}

export interface GrantDeps extends Pick<BearerInput, 'recordFailure' | 'registerSettlement'> {
  /** The host of each grant. Built only for a request that the grant's subject claims. */
  hosts: {
    schedule: () => ScheduleHost;
    key: Parameters<typeof keySubject>[0];
    subscription: Parameters<typeof subscriptionSubject>[0];
  };
  getJobStore: () => Parameters<typeof retainScheduleMCPCompletion>[2];
  bearerHost?: ScheduledMCPBearerHost;
  resolveTokenProvider?: HostUpstreamTokenProviderResolver;
}

/**
 * Sets a web chat run up under the grant of what started it: a schedule, an API key or an event
 * subscription. A schedule's sign-in is bound inside that grant, and `setup` runs last, so a
 * refused grant stops the run before anything of it is read or loaded.
 *
 * `setup` starts in the same tick for a request that none of them claims. Its first reads run
 * together, and a wait added here would delay every chat.
 */
export async function runUnderGrant<T>(
  run: GrantRun,
  deps: GrantDeps,
  setup: (resolver: UpstreamTokenProviderResolver | undefined) => Promise<T>,
): Promise<T> {
  const { req, signal, executionContext, jobCreatedAt } = run;
  const resolver = createScheduleUpstreamTokenProviderResolver(
    req,
    deps.resolveTokenProvider,
    signal,
    executionContext,
  );
  return initializeWithAuthority(
    {
      req,
      signal,
      context: getMCPRequestContext(req),
      executionContext,
      restoredJob: run.restoredJob,
      approvedToolCalls: run.approvedToolCalls,
    },
    [
      scheduleSubject(deps.hosts.schedule, (identity) =>
        retainScheduleMCPCompletion(
          identity,
          { streamId: readChatTurnState(req).streamId, createdAt: jobCreatedAt },
          deps.getJobStore(),
        ),
      ),
      keySubject(deps.hosts.key),
      subscriptionSubject(deps.hosts.subscription),
    ],
    () =>
      initializeWithScheduledMCPBearer(
        {
          req,
          context: getMCPRequestContext(req),
          executionContext,
          host: deps.bearerHost,
          signal,
          streamId: readChatTurnState(req).streamId,
          jobCreatedAt,
          recordFailure: deps.recordFailure,
          registerSettlement: deps.registerSettlement,
        },
        () => setup(resolver),
      ),
  );
}
