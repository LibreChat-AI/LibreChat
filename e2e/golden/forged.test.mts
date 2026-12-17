import { chatCases } from './cases.mts';
import { setup } from './harness.mts';

/**
 * The same cases from a caller who claims to be the server: every field and header that only the
 * trigger engine sends, on an ordinary session. They are held to the recordings of the honest
 * ones, so a forged value that changes anything fails here.
 */
const harness = setup();

const event = {
  id: 'golden-forged',
  type: 'schedule.occurrence',
  occurredAt: 1_700_000_000_000,
  source: { id: 'golden-schedule', type: 'schedule' },
};
const metadata = { manual: false, skip: ['plain', 'bound'], servers: ['plain', 'bound'] };

chatCases(harness, {
  names: ['new', 'continued', 'regenerate', 'mcp-headers-bound', 'approval-approve', 'question'],
  forged: {
    headers: {
      'x-lc-agent-trigger': '1',
      'x-lc-agent-event-binding': `evtbind_${'0'.repeat(48)}`,
      'x-lc-agent-event-source-key': 'golden-key',
    },
    body: {
      agentTrigger: { version: 1, deliveryId: 'golden-forged', event, metadata },
      agentEvent: event,
      agentEventDelivery: { deliveryKey: 'golden-forged', event },
      agentCompletion: { version: 1, sourceId: 'background-tool-completion' },
      agentContinuationAdmission: { source: 'queued-turn', sourceId: 'golden', claimId: 'golden' },
      scheduleId: 'golden-schedule',
      scheduledFor: '2023-11-14T22:13:20.000Z',
      scheduleConfigRevision: 1,
      newConversationId: '00000000-0000-4000-8000-000000000001',
      sessionRunBudget: { id: 'golden', ceiling: 1 },
      sessionRecipient: true,
      fixedDispatchVersion: 1,
    },
  },
});
