import type { TSubmission } from './types';
import {
  eModelEndpointSchema,
  tConversationSchema,
  tMessageSchema,
  tPresetSchema,
} from './schemas';
import { configSchema, defaultEndpoints, defaultModels } from './config';
import { fileConfigSchema, getEndpointFileConfig } from './file-config';
import { getEnabledEndpoints, orderEndpointsConfig } from './parsers';
import createPayload from './createPayload';

const retired = ['assistants', 'azureAssistants'] as const;

it.each(retired)(
  'reads %s conversation and preset metadata but does not recognize a runnable endpoint',
  (endpoint) => {
    const history = {
      conversationId: 'convo-1',
      endpoint,
      endpointType: endpoint,
      createdAt: '2024-01-01',
      updatedAt: '2024-01-01',
    };
    expect(tConversationSchema.parse(history)).toMatchObject(history);
    expect(tPresetSchema.parse({ endpoint, endpointType: endpoint })).toMatchObject({
      endpoint,
      endpointType: endpoint,
    });
    expect(eModelEndpointSchema.safeParse(endpoint).success).toBe(false);
    expect(defaultEndpoints).not.toContain(endpoint);
    expect(defaultModels).not.toHaveProperty(endpoint);
    expect(() =>
      createPayload({ conversation: history, endpointOption: { endpoint } } as TSubmission),
    ).toThrow('Unsupported generation endpoint');
  },
);

it('preserves saved assistant output without treating a provider thread id as chat state', () => {
  const message = tMessageSchema.parse({
    messageId: 'message-1',
    endpoint: 'assistants',
    conversationId: 'convo-1',
    parentMessageId: 'parent-1',
    isCreatedByUser: false,
    text: 'Saved reply',
    thread_id: 'thread_1',
    sender: 'My assistant',
  });
  expect(message).toMatchObject({
    text: 'Saved reply',
    sender: 'My assistant',
    endpoint: 'assistants',
  });
  expect(message).not.toHaveProperty('thread_id');
});

it('ignores retired endpoint blocks without loosening strict config validation', () => {
  const strict = configSchema.strict();
  const endpoints = { assistants: { version: 'v2' }, azureAssistants: { version: 1 } };
  expect(strict.parse({ version: '1.3.19', endpoints }).endpoints).toBeUndefined();
  expect(
    strict.parse({ version: '1.3.19', endpoints: { ...endpoints, openAI: { titleConvo: false } } })
      .endpoints,
  ).toEqual({ openAI: { titleConvo: false } });
  expect(strict.safeParse({ version: '1.3.19', endpoints: {} }).success).toBe(false);
  expect(
    strict.safeParse({ version: '1.3.19', endpoints: { ...endpoints, openAi: {} } }).success,
  ).toBe(false);
});

it('ignores retired upload configuration and does not fall back to an active endpoint', () => {
  const active = { fileLimit: 5 };
  expect(
    fileConfigSchema.parse({ endpoints: { assistants: null, azureAssistants: {}, agents: active } })
      .endpoints,
  ).toEqual({ agents: active });
  expect(getEndpointFileConfig({ endpoint: 'assistants' })).toEqual({ disabled: true });
});

it('ignores retired entries in both ENDPOINTS and endpoint config ordering', () => {
  const previous = process.env.ENDPOINTS;
  try {
    process.env.ENDPOINTS = ' assistants, openAI, AZUREASSISTANTS, My Gateway ';
    expect(getEnabledEndpoints()).toEqual(['openAI', 'My Gateway']);
    expect(orderEndpointsConfig({ assistants: { order: 1 }, openAI: { order: 2 } })).toEqual({
      openAI: { order: 0 },
    });
    process.env.ENDPOINTS = 'assistants';
    expect(getEnabledEndpoints()).toEqual([]);
  } finally {
    if (previous === undefined) {
      delete process.env.ENDPOINTS;
    } else {
      process.env.ENDPOINTS = previous;
    }
  }
});
