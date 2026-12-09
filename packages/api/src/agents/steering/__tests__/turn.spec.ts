import mongoose from 'mongoose';
import { createMethods, createModels } from '@librechat/data-schemas';
import { ContentTypes, EModelEndpoint, FileSources } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { BoundedSteerHost } from '../turn';
import { prepareBoundedSteerTurn, sendTurnCompletion } from '../turn';

type Request = Parameters<typeof prepareBoundedSteerTurn>[1];
type Input = Parameters<typeof prepareBoundedSteerTurn>[2];

const models = createModels(mongoose);
const user = models.User.hydrate({ _id: new mongoose.Types.ObjectId(), tenantId: 'tenant' });
const config = {
  config: {},
  fileStrategy: FileSources.local,
  imageOutputType: 'png',
  balance: { enabled: false },
  transactions: { enabled: false },
} satisfies AppConfig;
const req: Request = {
  user,
  body: { files: [], quotes: [], manualSkills: [] },
  config,
};
const input: Input = {
  endpointOption: { endpoint: EModelEndpoint.agents, agent_id: 'agent_saved' },
  protocol: 2,
  text: 'Initial turn',
  isNewConvo: false,
  isScheduledFire: false,
  isCompaction: false,
  isContinued: false,
  isRecoveredSteerRequest: false,
  hasQueuedTurnAdmissionSource: false,
};
const host: BoundedSteerHost = {
  db: {
    ...createMethods(mongoose),
    getFiles: async () => [],
    getMessages: async () => [],
  },
  pricing: createMethods(mongoose),
  transport: { noReplay: true, noRedirects: true, send: jest.fn(), startInitial: jest.fn() },
  limits: { initialMicrousd: 1, runMicrousd: 2 },
  decide: async () => undefined,
};

it('prepares a hosted existing text turn with empty attachment and skill lists', () => {
  expect(prepareBoundedSteerTurn(host, req, input)).toEqual(expect.any(Function));
});

const excluded: Array<[string, Partial<Request>, Partial<Input>]> = [
  ['handoff', {}, { handoff: { bind: jest.fn() } }],
  ['temporary chat', { body: { isTemporary: true } }, {}],
  ['new conversation', {}, { isNewConvo: true }],
  ['schedule', {}, { isScheduledFire: true }],
  ['event trigger', { _isAgentTrigger: true }, {}],
  ['compaction', {}, { isCompaction: true }],
  ['continuation', {}, { isContinued: true }],
  ['regeneration', {}, { isRegenerate: true }],
  ['edit', {}, { editedContent: { index: 0, type: ContentTypes.TEXT, text: 'edit' } }],
  ['response override', {}, { editedResponseMessageId: 'response' }],
  ['parent override', {}, { overrideParentMessageId: 'parent' }],
  ['user override', {}, { rawOverrideUserMessageId: 'user' }],
  ['conversation override', {}, { rawOverrideConversationId: 'conversation' }],
  ['recovered steer', {}, { isRecoveredSteerRequest: true }],
  ['queued admission', {}, { hasQueuedTurnAdmissionSource: true }],
  ['stored project', { resolvedConversation: { chatProjectId: 'project' } }, {}],
  [
    'requested project',
    {},
    { endpointOption: { ...input.endpointOption, chatProjectId: 'project' } },
  ],
  [
    'resolved project context',
    {
      chatProjectContext: {
        projectId: 'project',
        contextRevision: 1,
        instructions: '',
        file_ids: [],
        resources: [],
      },
    },
    {},
  ],
  ['files', { body: { files: [{ file_id: 'file' }] } }, {}],
  ['quotes', { body: { quotes: ['quote'] } }, {}],
  ['manual skills', { body: { manualSkills: ['skill'] } }, {}],
  [
    'reasoning override',
    { body: { reasoningOverride: { key: 'thinkingBudget', value: 1024 } } },
    {},
  ],
  ['legacy protocol', {}, { protocol: 1 }],
  [
    'non-agents endpoint',
    {},
    { endpointOption: { ...input.endpointOption, endpoint: EModelEndpoint.openAI } },
  ],
  ['no saved agent', {}, { endpointOption: { endpoint: EModelEndpoint.agents } }],
  ['no user', { user: undefined }, {}],
  ['balance enabled', { config: { ...config, balance: { enabled: true } } }, {}],
  ['transactions enabled', { config: { ...config, transactions: { enabled: true } } }, {}],
];

it.each(excluded)(
  'rejects a hosted %s turn without affecting unhosted turns',
  (_name, request, turn) => {
    expect(() =>
      prepareBoundedSteerTurn(host, { ...req, ...request }, { ...input, ...turn }),
    ).toThrow('Bounded steering is unavailable for this turn.');
    expect(
      prepareBoundedSteerTurn(undefined, { ...req, ...request }, { ...input, ...turn }),
    ).toBeUndefined();
  },
);

it('preserves the ordinary completion receiver and arguments when no bounded completion is wired', () => {
  const result = Promise.resolve('ordinary');
  const client = { sendCompletion: jest.fn(() => result) };
  const payload = { text: 'turn' };
  const opts = { messageId: 'message' };

  expect(sendTurnCompletion(client, payload, opts)).toBe(result);
  expect(client.sendCompletion.mock.contexts).toEqual([client]);
  expect(client.sendCompletion).toHaveBeenCalledWith(payload, opts);
});

it('does not fall back to ordinary completion when bounded completion fails', async () => {
  const error = new Error('bounded send failed');
  const client = { sendCompletion: jest.fn() };
  const boundedCompletion = jest.fn(async () => {
    throw error;
  });

  await expect(sendTurnCompletion(client, {}, { boundedCompletion })).rejects.toBe(error);
  expect(boundedCompletion).toHaveBeenCalledTimes(1);
  expect(client.sendCompletion).not.toHaveBeenCalled();
});
