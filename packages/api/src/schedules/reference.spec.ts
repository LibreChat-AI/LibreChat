import { fixedOccurrenceToken, tenantStorage } from '@librechat/data-schemas';
import type { OwnerText } from '~/protection/private/owner';
import { createKeylessText, createTestText } from '~/protection/private/keys.helper';
import { InMemoryJobStore } from '~/stream/implementations/InMemoryJobStore';
import { createFixedPauseReferences } from './reference';

/** References as servers issue them, valid until 2100. Each kind has to open while one may be out. */
const issued = {
  approval: {
    v1: 'v1:BwcHBwcHBwcHBwcH:2lqob7Sbq2su9emOpGUAbQ==:Ji2P/6vqFD6Cg5DoF5f7oXCSAC9FINonihpODDxlBuD5eEiCw7hqc4+CftY2TC7g8wDLXSimD+dd5X02PCo9Q+TE76UAQ+z3UhMCJgrAjGHWcD373fcbgO5YIIbQGl8tvn/KOlDxvcgk4c9bSwz8rZpy+cPqOa0ZLYTQl5mD0mA9xTn6m7TPY5TeL2tpEEnAoJx8uFP6MoBbHlbVRMLgIuYHRouItd3ThLZfqB8uHjEUN4gmuXqX2dqqVyqFccwMexY4wJBDOQkUWMik9nFeEpE0kWMpxCBurUTE566YLJ5j+GZuz9D3k06hRs5Ph7F8/1ozowew',
    v2: 'v2:CAgICAgICAgICAgI:B2JQjmG2NaBu1c7D9X2quA==:tGGIFtYXE/KuoED7elzTdYQA3wFNzqPkgqVmjB/+OJqRBuBKqm3nmLWUDBG2RCZFyPFr42Bzl1CBSaK4lCLPIuM1ZRgFgQwT3foRDwe6dBnZ6vMgo94yak7UNQyebOddgvs9TITpa1yoH7QjCjSKIXDGuyNjUhvQ7lCAfS9VPCNoPhI0VEHP1Wxf1mWoCqWL5pT5erVUtfT6q8QgHn6iZ81hZdThaCBWhLmR042cgqoH6EVoE8CsA2uVNLJBXRt7B+rdTtNv0a1F5K16So1nA0pMnDdCU/R92W4BOps/6QQik36O6UJDu2ZRQIZ5p6O8dlF5mYzj',
  },
  stream: {
    v1: 'v1:CQkJCQkJCQkJCQkJ:CdpZw4tM8ErXhQWSD3iCiA==:q2I1mfdp33UpvqxJmKuU7S0Ug3NXWFbHyTFmnroDuUjbw5eW0J6LGAtmLZU7I14D1whFiZ4rsnOlade5h7lWG16Juz1+U0KU6XheS/MuAY1FTklCn/qgDksXlafKSdf7hMouL9KTgw3zQ2OoXUYseQcii2+eyd/gHMzOucOMVdPQc3rlW6fLUAKEZHgH6tM/kv22c08kvrYjwHY/D2bxIlISn8C/Iz4ugzQKM0YFgrCEcANwoSFErQa/g38gxL3kNNgtFb8RN7lCFR7vHHJeN0B01tV/npcdwo8RhyKAFuOzj5LzoJCBdmj89p+gubM7Iywx2smC',
    v2: 'v2:CgoKCgoKCgoKCgoK:iKx1fVLWJ3OQm7N4y9km/w==:64/kj9l9/InE5FgD26jWO2hrHEwJlu7HfeEmlcPDWDqFNvmWcjaimIMKm30DEGO31qLB8UXWbxiUY+f25F4flQETriCdJFbGa1X+DQSJrdgnjfdU6IjbKg5GirXL5ELBMNWPzEg4s1XG2tSyeXqJLLVw6y9IGB/PYqE0QOO05mkPJleZ1QFjew7erBa7GlmQAdWDH7R8IQ48pnNOjOplPDDUtz8kW7lkEoPrOunUvUyzeCMQU87u0q3eCJYx98C30zHA/WHTo8ZHcOSNWdxAsGcCSAuKsxDmkGLqI2un8/3bgJDM6UZc/H+S2nwWpkwkI2ij4y5Q',
  },
};
const createdAt = 1766000000000;
const ref = {
  userId: 'owner',
  tenantId: 'tenant',
  conversationId: 'conversation',
  scheduleId: 'schedule',
  scheduledFor: new Date(createdAt),
  deliveryKey: 'delivery',
  anchorMessageId: 'anchor',
};
const purposes = ['approval', 'stream'] as const;
const versions = ['v1', 'v2'] as const;
const store = new InMemoryJobStore();
const pause = {
  createdAt,
  checkpointNamespace: 'checkpoint',
  anchorMessageId: 'anchor',
  pausedActionId: 'action',
  pausedProviderExecutionId: 'provider',
};
const fixedScheduleToken = fixedOccurrenceToken(ref);
const streamId = `fixed-schedule:${fixedScheduleToken}`;
const registry = { getFixedScheduleJob: async () => ({ ...pause, streamId }) };
const refsWith = (text: OwnerText) => createFixedPauseReferences({ text, registry, store });
const asOwner = <T>(work: () => Promise<T>) =>
  tenantStorage.run({ userId: ref.userId, tenantId: ref.tenantId }, work);

beforeAll(async () => {
  jest.useFakeTimers({ now: createdAt });
  await store.createJob(streamId, ref.userId, ref.conversationId, ref.tenantId);
  await store.updateJob(streamId, {
    fixedScheduleToken,
    scheduleId: ref.scheduleId,
    scheduledFor: ref.scheduledFor.toISOString(),
    endpoint: 'agents',
    agent_id: 'agent',
    status: 'requires_action',
    terminalPersistencePending: false,
    providerDrained: true,
    providerExecutionId: 'provider',
    providerExecutionStartedId: 'provider',
    checkpointNamespace: 'checkpoint',
    pendingActionId: 'action',
    pendingAction: {
      actionId: 'action',
      streamId,
      conversationId: ref.conversationId,
      threadId: ref.conversationId,
      createdAt,
      expiresAt: 4102444800000,
      payload: { type: 'ask_user_question', question: { question: 'Continue?' } },
    },
  });
});
afterAll(() => jest.useRealTimers());

it.each(purposes.flatMap((purpose) => versions.map((version) => [purpose, version] as const)))(
  'opens an issued %s reference in %s for its own purpose and chat only',
  (purpose, version) =>
    asOwner(async () => {
      const refs = refsWith(createTestText('schedules'));
      const value = issued[purpose][version];
      await expect(refs.resolve(purpose, ref, value)).resolves.toMatchObject({
        target: { pause: { actionId: 'action', createdAt } },
      });
      const wrong = purpose === 'approval' ? 'stream' : 'approval';
      await expect(refs.resolve(wrong, ref, value)).resolves.toBeNull();
      const elsewhere = { ...ref, conversationId: 'other' };
      await expect(refs.resolve(purpose, elsewhere, value)).resolves.toBeNull();
    }),
);

it('opens a v2 reference with the key of its owner only, made for schedules', () =>
  asOwner(async () => {
    for (const text of [
      createKeylessText(),
      createTestText('responses'),
      createTestText('schedules', { own: Buffer.alloc(32, 0x11) }),
    ])
      await expect(refsWith(text).resolve('approval', ref, issued.approval.v2)).resolves.toBeNull();
  }));

it('fails, rather than refuse the reference, where the key cannot be read now', () =>
  asOwner(async () => {
    const text = createKeylessText();
    const away = { ...text, unlock: () => Promise.reject(new Error('database away')) };
    await expect(refsWith(away).resolve('approval', ref, issued.approval.v2)).rejects.toThrow(
      'database away',
    );
  }));

it('issues new references as v2, which open', () =>
  asOwner(async () => {
    const refs = refsWith(createTestText('schedules'));
    const pair = await refs.issuePair(
      ref,
      { ...ref, actionId: 'action', createdAt },
      async () => true,
    );
    expect(pair?.approvalRef).toMatch(/^v2:/);
    expect(pair?.streamRef).toMatch(/^v2:/);
    await expect(refs.resolve('approval', ref, pair?.approvalRef)).resolves.not.toBeNull();
    await expect(refs.resolve('stream', ref, pair?.streamRef)).resolves.not.toBeNull();
  }));

it('issues nothing where the key of the owner cannot be had', () =>
  asOwner(async () => {
    const refs = refsWith(createKeylessText());
    const expected = { ...ref, actionId: 'action', createdAt };
    await expect(refs.issuePair(ref, expected, async () => true)).rejects.toThrow('no key');
    await expect(refs.issuePair(ref, expected, async () => false)).resolves.toBeNull();
  }));
