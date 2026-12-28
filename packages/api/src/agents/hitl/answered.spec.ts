import { FileSources } from 'librechat-data-provider';
import type {
  Agents,
  FiltersConfig,
  ToolInputForm,
  MessageFilterField,
  MessageFilterPiiConfig,
} from 'librechat-data-provider';
import type { Request, Response } from 'express';
import type { ResumeContentProtectionDependencies } from './protection';
import type { PreflightResumeContentInput } from './preflight';
import { assertModelBoundContent } from '~/middleware/modelBoundContent';
import { createShareContentPreflight } from '~/shared-links/protection';
import { assertConversationImportContentAllowed } from '../../imports';
import { createMessageFilterPii } from '~/middleware/messageFilterPii';
import { preflightResumeContent } from './preflight';
import { attachToolInputs } from './input';

const SECRET = 'PRIVATE-ANSWER';
const patterns = {
  starterPatterns: [],
  customPatterns: [{ id: 'private', label: 'private', regex: SECRET }],
};

const messages = (
  fields?: MessageFilterField[],
  action?: 'block' | 'audit' | 'redact',
): FiltersConfig => ({
  messages: { pii: { ...patterns, ...(fields && { fields }), ...(action && { action }) } },
});

interface Policy {
  filters?: FiltersConfig;
  legacyPii?: MessageFilterPiiConfig;
}

/** Each one refuses an answer to `ask_user_question` or the edited arguments of a call. */
const refusing: [string, Policy][] = [
  ['messages', { filters: messages() }],
  ['only answers', { filters: messages(['answer']) }],
  ['answers, to replace', { filters: messages(['answer'], 'redact') }],
  ['tool arguments', { filters: { toolArguments: { pii: patterns } } }],
  ['the older message filter', { legacyPii: patterns }],
];

const form: ToolInputForm = {
  server: 'calendar',
  questions: [
    {
      key: 'who',
      kind: 'form',
      message: 'For whom?',
      fields: [{ name: 'name', label: 'Name', kind: 'text', required: true }],
    },
  ],
};
const answers = {
  call: { replies: { who: { action: 'accept' as const, content: { name: SECRET } } } },
};
const call = {
  type: 'tool_call',
  tool_call: { id: 'call', name: 'book_mcp_calendar', args: '{}', output: 'Booked' },
};
const pendingAction: Agents.PendingAction = {
  actionId: 'action',
  streamId: 'conversation',
  conversationId: 'conversation',
  createdAt: 1,
  payload: {
    type: 'tool_input',
    id: 'pause',
    requests: [
      { tool_call_id: 'call', name: 'book_mcp_calendar', arguments: {}, request: form, round: 1 },
    ],
  },
};
const [stored] = attachToolInputs([call], {
  resolvedToolInputs: [
    { toolCallId: 'call', input: { actionId: 'action', form, answer: answers.call } },
  ],
});
/** A reply as the resumed run saves it. */
const reply = { messageId: 'reply', isCreatedByUser: false, role: 'assistant', content: [stored] };

const send = async ({ filters, legacyPii }: Policy) => {
  const json = jest.fn();
  const status = jest.fn(() => ({ json }));
  const next = jest.fn();
  await createMessageFilterPii({ getConfig: () => legacyPii, getFilters: () => filters })(
    { body: { inputs: answers } } as Request,
    { status } as unknown as Response,
    next,
  );
  return { status, next };
};

const dependencies = (): ResumeContentProtectionDependencies => ({
  getAgentCheckpointer: jest.fn().mockResolvedValue(undefined),
  checkAccess: jest.fn(),
  getMessages: jest.fn().mockResolvedValue([]),
  getFiles: jest.fn().mockResolvedValue([]),
  getAgent: jest.fn().mockResolvedValue(null),
  getActions: jest.fn().mockResolvedValue([]),
  getUserMemories: jest.fn().mockResolvedValue([]),
  getRoleByName: jest.fn(),
  openActionMetadata: jest.fn(),
  canAccessAgent: jest.fn().mockResolvedValue(true),
});

const resume = ({ filters, legacyPii }: Policy) =>
  preflightResumeContent(
    {
      appConfig: {
        config: {},
        fileStrategy: FileSources.local,
        imageOutputType: 'webp',
        filters,
        ...(legacyPii && { messageFilter: { pii: legacyPii } }),
      },
      endpointOption: undefined,
      conversationId: 'conversation',
      user: { id: 'user', role: 'USER' } as PreflightResumeContentInput['user'],
      jobMetadata: {
        responseMessageId: 'reply',
        userMessage: { messageId: 'question', parentMessageId: 'parent', text: 'Book a room' },
      },
      pendingAction,
      body: {},
      resumeValue: { type: 'tool_input', id: 'pause', answers },
      resumeState: { runSteps: [], aggregatedContent: [call] },
      liveFiles: [],
      isTemporary: true,
      checkpointNamespace: 'generation',
      resolvedAddedAgent: undefined,
    },
    dependencies(),
  );

describe('an answer to the question of a tool', () => {
  describe.each(refusing)('with a policy for %s', (_name, policy) => {
    it('is refused before the run goes on', async () => {
      await expect(resume(policy)).rejects.toMatchObject({ code: 'content_filter_block' });
    });

    it('is refused in a saved reply that goes to a model', () => {
      expect(() => assertModelBoundContent({ ...policy, storedMessages: [reply] })).toThrow();
    });

    it('is refused in a chat that is imported', async () => {
      const imported = { ...reply, isUserSubmitted: true };
      await expect(
        assertConversationImportContentAllowed(
          policy.filters,
          { conversations: [], messages: [imported] },
          { legacyPii: policy.legacyPii },
        ),
      ).rejects.toMatchObject({ code: 'content_filter_block' });
    });

    it('is refused in a chat that is shared', async () => {
      const preflight = createShareContentPreflight(policy.filters, {
        legacyPii: policy.legacyPii,
      });
      await expect(preflight?.({ messages: [reply] })).rejects.toMatchObject({
        code: 'content_filter_block',
      });
    });
  });

  it.each(refusing.filter(([name]) => name !== 'tool arguments'))(
    'is refused as it arrives, with a policy for %s',
    async (_name, policy) => {
      const { status, next } = await send(policy);
      expect(status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    },
  );

  it('passes where a match is only recorded', async () => {
    const policy = { filters: messages(undefined, 'audit') };
    const { status, next } = await send(policy);
    expect(status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    await expect(resume(policy)).resolves.toBeDefined();
  });

  it('leaves the words of the server out of what the person is held to', () => {
    const [part] = attachToolInputs([call], {
      resolvedToolInputs: [
        {
          toolCallId: 'call',
          input: {
            actionId: 'action',
            form: { ...form, questions: [{ ...form.questions[0], message: SECRET }] },
            answer: { replies: { who: { action: 'decline' } } },
          },
        },
      ],
    });
    expect(() =>
      assertModelBoundContent({
        filters: messages(['answer']),
        storedMessages: [{ ...reply, content: [part] }],
      }),
    ).not.toThrow();
  });
});
