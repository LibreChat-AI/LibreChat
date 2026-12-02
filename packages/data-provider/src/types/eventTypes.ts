import { z } from 'zod';

/** Providers whose events can start or continue an agent run. */
export const AGENT_EVENT_PROVIDERS = ['github', 'linear', 'webhook'] as const;
export type AgentEventProvider = (typeof AGENT_EVENT_PROVIDERS)[number];

/**
 * The one type every delivery from a webhook source has. A generic sender names its own
 * events, and those names are open-ended, so they are not ids here: a subscription narrows
 * on them with its `types` filter instead. A stored value like the ids below, never renamed.
 */
export const WEBHOOK_EVENT_TYPE = 'webhook.received';

/**
 * Every event an agent can be subscribed to. These are stored values: a subscription lists
 * them, a queued delivery carries one, and the client keys its wording on them, so an entry is
 * never renamed or reused once it has shipped.
 *
 * An id is `<provider>.<event>.<action>`, in the provider's own words: for GitHub, the
 * `X-GitHub-Event` header and the payload's `action`. It therefore also names the webhook
 * event an operator has to enable on the GitHub App. For Linear, the body's `type` and `action`
 * in lower case. A webhook source has the one id above, whatever its sender calls an event.
 *
 * Linear's two agent-session events, a person mentioning or delegating to the app and a person
 * writing into a session, are answered inside the session: the run's answer is posted back as
 * the session's response.
 */
export const AGENT_EVENT_TYPES = [
  'github.pull_request_review.submitted',
  'github.pull_request_review_comment.created',
  'github.issue_comment.created',
  'github.check_suite.completed',
  'github.pull_request.closed',
  'github.issues.opened',
  'github.issues.reopened',
  WEBHOOK_EVENT_TYPE,
  'linear.issue.create',
  'linear.issue.update',
  'linear.comment.create',
  'linear.agent_session.created',
  'linear.agent_session.prompted',
] as const;
export type AgentEventType = (typeof AGENT_EVENT_TYPES)[number];

export const agentEventTypeSchema = z.enum(AGENT_EVENT_TYPES);

const types: ReadonlySet<string> = new Set(AGENT_EVENT_TYPES);

export function isAgentEventType(value: unknown): value is AgentEventType {
  return typeof value === 'string' && types.has(value);
}
