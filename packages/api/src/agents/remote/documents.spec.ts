import { Readable } from 'node:stream';
import { logger } from '@librechat/data-schemas';
import {
  Providers,
  formatAgentMessages,
  initializeModel,
  prepareProviderRequest,
} from '@librechat/agents';
import type { InputItem } from '../responses/types';
import type { ChatMessage } from '../openai/types';
import type { FileInputHost } from './documents';
import type { ServerRequest } from '~/types';
import { resolveRemoteInputFiles, prepareRemoteResponseFileMessages } from './documents';
import { convertInputToMessages } from '../responses/service';
import { DocumentServiceError } from '~/files/upload/errors';
import { createValidPdf } from '~/files/encode/pdf.fixture';
import { convertMessages } from '../openai/service';
import * as parser from '~/files/pdf-process';

const busy = new DocumentServiceError('BUSY');
const UNCHECKED = 'The PDF could not be checked right now. Try again.';

const payload = { filename: 'notes.txt', file_data: 'data:text/plain;base64,d29ya3M=' };
function host(provider = Providers.OPENAI, config?: ServerRequest['config']) {
  const primaryConfig = { endpoint: provider, provider, model_parameters: {} };
  return {
    req: { config } as ServerRequest,
    principal: { userId: 'owner', tenantId: 'tenant' },
    primaryConfig,
    recipients: [primaryConfig],
    getOwnedFiles: jest.fn(),
    getStrategyFunctions: jest.fn(),
  } satisfies FileInputHost;
}

describe('remote document inputs', () => {
  it.each([
    [Providers.OPENAI, { type: 'file', file: payload }],
    [
      Providers.ANTHROPIC,
      { type: 'document', source: { type: 'text', data: 'works', media_type: 'text/plain' } },
    ],
    [Providers.GOOGLE, { type: 'media', data: 'd29ya3M=', mimeType: 'text/plain' }],
    [
      Providers.BEDROCK,
      { type: 'file', source_type: 'base64', data: 'd29ya3M=', mime_type: 'text/plain' },
    ],
  ] as const)(
    'formats Chat and Responses files for %s and preserves part order',
    async (provider, expected) => {
      const deps = host(provider);
      const chat: ChatMessage[] = [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'before' },
            { type: 'file', file: payload },
            { type: 'text', text: 'after' },
          ],
        },
      ];
      const responses: InputItem[] = [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'before' },
            { type: 'input_file', ...payload },
            { type: 'input_text', text: 'after' },
          ],
        },
      ];
      const expectedContent = [
        { type: 'text', text: 'before' },
        expect.objectContaining(expected),
        { type: 'text', text: 'after' },
      ];
      const chatMap = await resolveRemoteInputFiles('chat', chat, deps);
      const responsesMap = await resolveRemoteInputFiles('responses', responses, deps);
      expect(
        formatAgentMessages(convertMessages(chat, chatMap) as never).messages[0].content,
      ).toEqual(expectedContent);
      expect(
        formatAgentMessages(convertInputToMessages(responses, 2, responsesMap)).messages[0].content,
      ).toEqual(expectedContent);
      expect(convertInputToMessages(responses)[0].content).toContainEqual({
        type: 'text',
        text: '[File: notes.txt]',
      });
      expect(deps.getOwnedFiles).not.toHaveBeenCalled();
      expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
    },
  );

  it('preserves a document submitted as a Responses function result at the SDK boundary', async () => {
    const result: InputItem[] = [
      { type: 'function_call', call_id: 'c', name: 'report', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output: [{ type: 'input_file', ...payload }] },
    ];
    const files = await resolveRemoteInputFiles('responses', result, host(Providers.ANTHROPIC));
    const { messages } = formatAgentMessages(convertInputToMessages(result, 2, files));
    expect(messages[messages.length - 1]?.content).toEqual([
      expect.objectContaining({
        type: 'document',
        source: { type: 'text', media_type: 'text/plain', data: 'works' },
      }),
    ]);
  });

  it.each([
    [[Providers.OPENAI]],
    [[Providers.OPENROUTER]],
    [[Providers.GOOGLE]],
    [[Providers.ANTHROPIC, Providers.GOOGLE]],
  ])('keeps a file in a function result a filename placeholder for %s', async (providers) => {
    const recipients = providers.map((provider) => ({ provider, endpoint: provider }));
    const deps = { ...host(providers[0]), primaryConfig: recipients[0], recipients };
    const output = [
      { type: 'input_text' as const, text: 'before' },
      { type: 'input_file' as const, ...payload },
      { type: 'input_file' as const, filename: 'stored.pdf', file_id: 'stored' },
      { type: 'input_file' as const, file_url: 'https://files.example/a?token=private' },
    ];
    const input: InputItem[] = [
      { role: 'user', content: [{ type: 'input_file', ...payload }] },
      { type: 'function_call', call_id: 'c', name: 'report', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c', output },
    ];
    const files = await resolveRemoteInputFiles('responses', input, deps);
    expect(files?.size).toBe(1);
    const { messages } = formatAgentMessages(convertInputToMessages(input, 2, files));
    expect(messages[messages.length - 1].content).toEqual([
      { type: 'text', text: 'before' },
      { type: 'text', text: '[File: notes.txt]' },
      { type: 'text', text: '[File: stored.pdf]' },
      { type: 'text', text: '[File: unknown]' },
    ]);
    expect(await resolveRemoteInputFiles('responses', input.slice(1), deps)).toBeUndefined();
    expect(deps.getOwnedFiles).not.toHaveBeenCalled();
    expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
  });

  describe('files in function results', () => {
    const inline = (filename: string, content: Buffer, type = 'text/plain') => ({
      type: 'input_file' as const,
      filename,
      file_data: `data:${type};base64,${content.toString('base64')}`,
    });
    const result = (call_id: string, ...output: object[]) => ({
      type: 'function_call_output',
      call_id,
      output,
    });
    const limited = (limits: object, model = 'claude-sonnet-4-20250514') => {
      const deps = host(Providers.ANTHROPIC);
      const primaryConfig = { ...deps.primaryConfig, model_parameters: { model } };
      const config = { fileConfig: { endpoints: { anthropic: limits } } };
      const req = { config } as unknown as ServerRequest;
      return { ...deps, req, primaryConfig, recipients: [primaryConfig] };
    };
    const leftOut = (name: string, reason: string) => ({
      type: 'text',
      text: `[File: ${name}] Left out: ${reason}`,
    });
    const overLimit = 'The files exceed the configured attachment limit.';

    it.each([
      ['Azure', { provider: Providers.AZURE, endpoint: 'azureOpenAI' }],
      ['a custom endpoint', { provider: Providers.OPENAI, endpoint: 'My Gateway' }],
    ])('follows the API that %s uses', async (_name, agent) => {
      const input = [result('c', inline('a.txt', Buffer.from('a')))];
      const resolve = (useResponsesApi: boolean) => {
        const primaryConfig = { ...agent, model_parameters: { model: 'gpt-4.1', useResponsesApi } };
        const deps = { ...host(agent.provider), primaryConfig, recipients: [primaryConfig] };
        return resolveRemoteInputFiles('responses', input, deps);
      };
      expect([...(await resolve(true))!.values()]).toEqual(input[0].output);
      expect(await resolve(false)).toBeUndefined();
    });

    it('shares the size limit with attachments and keeps the newest results', async () => {
      const file = (name: string) => inline(name, Buffer.from('x'.repeat(400_000)));
      const [sent, old, middle, recent] = ['sent', 'old', 'middle', 'recent'].map(file);
      const input = [
        { role: 'user', content: [sent] },
        result('1', old, middle),
        result('2', recent),
      ];
      const files = await resolveRemoteInputFiles(
        'responses',
        input,
        limited({ totalSizeLimit: 1 }),
      );
      expect(files?.get(sent)).toMatchObject({ type: 'document' });
      expect(files?.get(recent)).toMatchObject({ type: 'document' });
      expect(files?.get(middle)).toEqual(leftOut('middle', overLimit));
      expect(files?.get(old)).toEqual(leftOut('old', overLimit));
    });

    it.each([
      [
        'one file',
        { fileSizeLimit: 1 },
        inline('big.txt', Buffer.from('x'.repeat(1_100_000))),
        'File input exceeds the size limit or its type is disallowed for the configured endpoint.',
      ],
      ['the file count', { fileLimit: 1 }, inline('second.txt', Buffer.from('x')), overLimit],
      [
        'the pages of a PDF',
        {},
        inline('long.pdf', createValidPdf(101), 'application/pdf'),
        'The document content or size is invalid for the configured provider.',
      ],
    ])('names a file over the limit for %s', async (_limit, limits, over, reason) => {
      const sent = inline('sent.txt', Buffer.from('x'));
      const input = [{ role: 'user', content: [sent] }, result('1', over)];
      const files = await resolveRemoteInputFiles('responses', input, limited(limits));
      expect(files?.get(sent)).toMatchObject({ type: 'document' });
      expect(files?.get(over)).toEqual(leftOut(over.filename, reason));
    });

    it('names a PDF that could not be checked in time', async () => {
      const spy = jest.spyOn(parser, 'parsePdfInProcess').mockRejectedValueOnce(busy);
      const late = inline('late.pdf', createValidPdf(3), 'application/pdf');
      const files = await resolveRemoteInputFiles('responses', [result('1', late)], limited({}));
      expect(files?.get(late)).toEqual(leftOut('late.pdf', UNCHECKED));
      spy.mockRestore();
    });

    it('names files it may not read, and lends only delivered ones to the worker', async () => {
      const owned = { type: 'input_file', file_id: 'stored' };
      const foreign = { type: 'input_file', file_id: 'foreign', filename: 'theirs.txt' };
      const broken = { type: 'input_file', filename: 'broken.txt', file_data: 'oops' };
      const remote = { type: 'input_file', file_url: 'https://files.example/a' };
      const selectSdkFiles = jest.fn();
      const deps = {
        ...host(Providers.ANTHROPIC),
        getOwnedFiles: jest.fn().mockResolvedValue([
          {
            file_id: 'stored',
            filename: 'mine.txt',
            type: 'text/plain',
            bytes: 5,
            source: 'local',
            filepath: 'mine.txt',
          },
        ]),
        getStrategyFunctions: jest.fn(() => ({
          getDownloadStream: jest.fn(async () => Readable.from(['works'])),
        })),
        selectSdkFiles,
      };
      const input = [result('1', owned, foreign, broken, remote)];
      const files = await resolveRemoteInputFiles('responses', input, deps);
      expect(files?.get(owned)).toMatchObject({ type: 'document' });
      expect(files?.get(foreign)).toEqual(leftOut('theirs.txt', 'File not found.'));
      expect(files?.get(broken)).toEqual(
        leftOut('broken.txt', 'file_data must be a nonempty base64 data URL with a MIME type.'),
      );
      expect(files?.get(remote)).toEqual(
        leftOut('unknown', 'This document origin is not enabled.'),
      );
      expect(deps.getOwnedFiles).toHaveBeenCalledTimes(1);
      expect(selectSdkFiles.mock.calls).toEqual([[['stored']]]);
    });

    it('names a stored file that is over the limit', async () => {
      const stored = { file_id: 'stored', filename: 'mine.txt', type: 'text/plain' };
      const part = { type: 'input_file', file_id: 'stored' };
      const files = await resolveRemoteInputFiles('responses', [result('1', part)], {
        ...limited({ totalSizeLimit: 1 }),
        getOwnedFiles: jest.fn().mockResolvedValue([{ ...stored, bytes: 2_000_000 }]),
      });
      expect(files?.get(part)).toEqual(leftOut('mine.txt', overLimit));
    });

    it.each([
      ['total size', { totalSizeLimit: 1 }, false],
      ['file count', { fileLimit: 2 }, false],
      ['total size, with a file from an earlier turn', { totalSizeLimit: 1 }, true],
    ])('counts a file each time it is returned: %s', async (_limit, limits, hasReplay) => {
      const content = 'x'.repeat(400_000);
      const stored = {
        file_id: 'stored',
        filename: 'mine.txt',
        type: 'text/plain',
        bytes: content.length,
        source: 'local',
        filepath: 'mine.txt',
      };
      const prior = inline('prior.txt', Buffer.from('x'));
      const parts = [1, 2, 3].map(() => ({ type: 'input_file', file_id: 'stored' }));
      const input = [
        ...(hasReplay ? [{ role: 'user', content: [prior] }] : []),
        ...parts.map((part, i) => result(String(i), part)),
      ];
      const files = await resolveRemoteInputFiles('responses', input, {
        ...limited(limits),
        ...(hasReplay ? { replayedParts: new Set([prior]) } : {}),
        getOwnedFiles: jest.fn().mockResolvedValue([stored]),
        getStrategyFunctions: () => ({
          getDownloadStream: jest.fn(async () => Readable.from([content])),
        }),
      });
      expect(parts.map((part) => files?.get(part)?.type)).toEqual(['text', 'document', 'document']);
      expect(files?.get(parts[0])).toEqual(leftOut('mine.txt', overLimit));
    });

    it('ends the run when storage cannot be read or the request is cancelled', async () => {
      const stored = {
        file_id: 'stored',
        filename: 'mine.txt',
        type: 'text/plain',
        bytes: 5,
        source: 'local',
        filepath: 'mine.txt',
      };
      const input = [result('1', { type: 'input_file', file_id: 'stored' })];
      const resolve = (deps: Partial<FileInputHost>) =>
        resolveRemoteInputFiles('responses', input, {
          ...host(Providers.ANTHROPIC),
          getOwnedFiles: jest.fn().mockResolvedValue([stored]),
          getStrategyFunctions: () => ({
            getDownloadStream: jest.fn().mockRejectedValue(new Error('down')),
          }),
          ...deps,
        });
      const getOwnedFiles = jest.fn().mockRejectedValue(new Error('down'));
      await expect(resolve({ getOwnedFiles })).rejects.toMatchObject({ status: 502 });
      await expect(resolve({})).rejects.toMatchObject({ status: 502 });
      await expect(resolve({ signal: AbortSignal.abort() })).rejects.toThrow('cancelled');
    });

    it('applies the content policy of attachments', async () => {
      const file = inline('a.txt', Buffer.from('a'));
      const req = {
        config: { filters: { files: { pii: { uninspectable: 'block' } } } },
      } as unknown as ServerRequest;
      const deps = { ...host(Providers.ANTHROPIC), req };
      const refusal = (input: object[]) =>
        resolveRemoteInputFiles('responses', input, deps).then(
          () => 'delivered',
          (error) => error,
        );
      const attached = await refusal([{ role: 'user', content: [file] }]);
      const returned = await refusal([result('1', file)]);
      expect(attached).toBeInstanceOf(Error);
      expect(returned).toEqual(attached);
    });
  });

  it.each([Providers.OPENAI, Providers.ANTHROPIC, Providers.GOOGLE, Providers.BEDROCK])(
    'rejects malformed PDF data for %s',
    async (provider) => {
      const part = {
        type: 'input_file',
        filename: 'read.pdf',
        file_data: 'data:application/pdf;base64,YnJva2Vu',
      };
      await expect(
        resolveRemoteInputFiles('responses', [{ role: 'user', content: [part] }], host(provider)),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it.each(['chat', 'responses'] as const)(
    'explicitly rejects external file URLs for %s',
    async (protocol) => {
      const fields = { file_url: 'https://example.com/report.pdf' };
      const part =
        protocol === 'chat' ? { type: 'file', file: fields } : { type: 'input_file', ...fields };
      await expect(
        resolveRemoteInputFiles(protocol, [{ role: 'user', content: [part] }], host()),
      ).rejects.toMatchObject({ status: 400 });
    },
  );

  it('uses the Azure Responses wire shape and rejects Azure Chat Completions', async () => {
    const deps = host(Providers.AZURE);
    const part = { type: 'input_file', ...payload };
    const input = [{ role: 'user', content: [part] }];
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toThrow(
      'does not support',
    );
    deps.primaryConfig.model_parameters = { useResponsesApi: true };
    const files = await resolveRemoteInputFiles('responses', input, deps);
    expect(files?.get(part)).toEqual({ type: 'input_file', ...payload });
  });

  describe('agents that cannot read documents', () => {
    const azure = {
      endpoint: 'azureOpenAI',
      provider: 'azureOpenAI',
      model_parameters: { useResponsesApi: false },
    };
    const input = [{ role: 'user', content: [{ type: 'file', file: payload }] }];
    const run = (
      agent: Partial<FileInputHost['primaryConfig']>,
      handoffs = [] as (typeof azure)[],
    ) => {
      const deps = host(Providers.OPENAI, {
        fileConfig: { endpoints: { azureOpenAI: { supportedMimeTypes: ['application/pdf'] } } },
      } as unknown as ServerRequest['config']);
      const primaryConfig = { ...deps.primaryConfig, ...agent };
      return resolveRemoteInputFiles('chat', input, {
        ...deps,
        primaryConfig,
        recipients: [primaryConfig, ...handoffs],
      });
    };

    it.each([
      ['a loaded subagent', { subagentAgentConfigs: [azure] }],
      ['a subagent loaded on demand', { lazySubagentConfigs: [azure] }],
      ['a member of a subagent graph', { subagentGraphConfigs: [{ memberConfigs: [azure] }] }],
    ])('do not block the file when they are %s, which never receives it', async (_kind, agent) => {
      expect((await run(agent))?.size).toBe(1);
    });

    it('block the file when they take over the conversation', async () => {
      await expect(run({}, [azure])).rejects.toThrow('does not support document input');
    });
  });

  it('batches references by owner and tenant, reads each unique stored file once, and preserves repeated positions', async () => {
    const deps = host(Providers.GOOGLE);
    deps.getOwnedFiles.mockResolvedValue([
      {
        file_id: 'f',
        source: 'local',
        filepath: 'f.txt',
        filename: 'f.txt',
        type: 'text/plain',
        bytes: 5,
      },
    ]);
    const getDownloadStream = jest.fn(async () => Readable.from(['works']));
    deps.getStrategyFunctions.mockReturnValue({ getDownloadStream });
    const left = { type: 'file', file: { file_id: 'f' } };
    const right = { ...left };
    const input = [{ role: 'user', content: [left, right] }];
    const files = await resolveRemoteInputFiles('chat', input, deps);
    expect(deps.getOwnedFiles).toHaveBeenCalledWith(['f'], { userId: 'owner', tenantId: 'tenant' });
    expect(getDownloadStream).toHaveBeenCalledTimes(1);
    expect(files?.get(left)).toEqual({ type: 'media', mimeType: 'text/plain', data: 'd29ya3M=' });
    expect(files?.get(right)).toEqual(files?.get(left));
  });

  it.each(['two IDs', 'repeated ID', 'mixed inline and ID'])(
    'enforces the Responses aggregate byte cap before any blob read: %s',
    async (variant) => {
      const deps = host(Providers.OPENAI, {
        fileConfig: {
          serverFileSizeLimit: 256,
          endpoints: { default: { fileSizeLimit: 256, totalSizeLimit: 512, fileLimit: 8 } },
        },
      } as unknown as ServerRequest['config']);
      const MiB = 1024 * 1024;
      const file = (id: string, bytes: number) => ({
        file_id: id,
        filename: 'report.txt',
        type: 'text/plain',
        source: 'local',
        filepath: id,
        bytes,
      });
      deps.getOwnedFiles.mockResolvedValue([
        file('a', variant === 'mixed inline and ID' ? 50 * MiB : 26 * MiB),
        file('b', 26 * MiB),
      ]);
      const first = { type: 'input_file', file_id: 'a' };
      const second =
        variant === 'mixed inline and ID'
          ? { type: 'input_file', ...payload }
          : { type: 'input_file', file_id: variant === 'two IDs' ? 'b' : 'a' };
      const input = [{ role: 'user', content: [first, second] }];
      await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
        status: 413,
      });
      expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
    },
  );

  it('bounds the storage stream by the size admitted for the request', async () => {
    const deps = host(Providers.GOOGLE);
    deps.getOwnedFiles.mockResolvedValue([
      {
        file_id: 'small',
        filename: 'notes.txt',
        type: 'text/plain',
        source: 'local',
        filepath: 'notes.txt',
        bytes: 1,
      },
    ]);
    deps.getStrategyFunctions.mockReturnValue({
      getDownloadStream: async () => Readable.from(['longer']),
    });
    const input = [{ role: 'user', content: [{ type: 'input_file', file_id: 'small' }] }];
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
      status: 413,
    });
  });

  it('sanitizes unexpected storage errors before they can reach the client or its logs', async () => {
    const deps = host(Providers.GOOGLE);
    deps.getOwnedFiles.mockResolvedValue([
      {
        file_id: 'f',
        filename: 'f.txt',
        type: 'text/plain',
        source: 'local',
        filepath: 'f.txt',
        bytes: 10,
      },
    ]);
    deps.getStrategyFunctions.mockReturnValue({
      getDownloadStream: async () => {
        throw new Error('https://example.org/a?X-Amz-Signature=private');
      },
    });
    const input = [{ role: 'user', content: [{ type: 'input_file', file_id: 'f' }] }];
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
      status: 502,
      message: 'Document storage could not be read.',
    });
  });

  it('rejects binary input labeled as text before it enters a model message', async () => {
    const input = [
      {
        role: 'user',
        content: [
          { type: 'input_file', filename: 'a.txt', file_data: 'data:text/plain;base64,/wA=' },
        ],
      },
    ];
    await expect(resolveRemoteInputFiles('responses', input, host())).rejects.toMatchObject({
      status: 400,
    });
  });

  it('retains explicit PDF detail only for recipients that can accept it', async () => {
    const deps = host(Providers.OPENAI);
    deps.primaryConfig.model_parameters = { useResponsesApi: true };
    const part = {
      type: 'input_file',
      filename: 'a.pdf',
      file_data: 'data:application/pdf;base64,' + createValidPdf(1).toString('base64'),
      detail: 'low',
    };
    const input = [{ role: 'user', content: [part] }];
    expect((await resolveRemoteInputFiles('responses', input, deps))?.get(part)).toMatchObject({
      type: 'input_file',
      detail: 'low',
    });
    await expect(
      resolveRemoteInputFiles('responses', input, host(Providers.ANTHROPIC)),
    ).rejects.toMatchObject({ status: 400 });
  });

  it('fails a mixed accessible/inaccessible batch before opening storage', async () => {
    const deps = host();
    deps.getOwnedFiles.mockResolvedValue([{ file_id: 'a', bytes: 5 }]);
    const input = [
      { role: 'user', content: ['a', 'b'].map((file_id) => ({ type: 'input_file', file_id })) },
    ];
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
      status: 404,
      message: 'File not found.',
    });
    expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { file_data: 'test' },
    { ...payload, file_id: 'id' },
    { ...payload, file_data: 'data:text/plain;base64,a==' },
    { ...payload, file_data: 'data:text/plain;base64,not-valid!' },
    { file_id: { $ne: null } },
  ])(
    'rejects malformed file data or references before looking up stored files',
    async (invalid) => {
      const deps = host();
      await expect(
        resolveRemoteInputFiles(
          'chat',
          [{ role: 'user', content: [{ type: 'file', file: invalid }] }],
          deps,
        ),
      ).rejects.toMatchObject({ status: 400 });
      expect(deps.getOwnedFiles).not.toHaveBeenCalled();
    },
  );

  it('applies the configured custom endpoint MIME policy before encoding', async () => {
    const deps = host(Providers.OPENAI, {
      fileConfig: {
        endpoints: { 'private-endpoint': { supportedMimeTypes: ['application/pdf'] } },
      },
    } as unknown as ServerRequest['config']);
    const agent = { ...deps.primaryConfig, endpoint: 'private-endpoint' };
    const input = [{ role: 'user', content: [{ type: 'file', file: payload }] }];
    await expect(
      resolveRemoteInputFiles('chat', input, {
        ...deps,
        primaryConfig: agent,
        recipients: [agent],
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringContaining('disallowed') });
  });

  it('counts every occurrence of the same file against the configured limit', async () => {
    const deps = host(Providers.OPENAI, {
      fileConfig: { endpoints: { openAI: { fileLimit: 1 } } },
    } as unknown as ServerRequest['config']);
    deps.getOwnedFiles.mockResolvedValue([{ file_id: 'owned', type: 'text/plain', bytes: 20 }]);
    const input = [
      { role: 'user', content: [1, 2].map(() => ({ type: 'input_file', file_id: 'owned' })) },
    ];
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
      status: 413,
    });
    expect(deps.getOwnedFiles).not.toHaveBeenCalled();
    expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
  });

  it('does no I/O or work for a text-only request on a host without storage', async () => {
    await expect(
      resolveRemoteInputFiles('chat', [{ role: 'user', content: 'hello' }]),
    ).resolves.toBeUndefined();
  });
});

it.each([
  [Providers.OPENAI, false],
  [Providers.ANTHROPIC, false],
  [Providers.OPENAI, true],
  [Providers.ANTHROPIC, true],
] as const)(
  'delivers a Responses function-result document on the final %s provider request with mixed recipients=%s',
  async (provider, mixed) => {
    const model = provider === Providers.OPENAI ? 'gpt-4.1' : 'claude-sonnet-4-20250514';
    const primaryConfig = {
      provider,
      endpoint: provider,
      model_parameters: { model, useResponsesApi: provider === Providers.OPENAI },
    };
    const padding = Buffer.from(`%${'x'.repeat(1_000_000)}\n`);
    const pdf = Buffer.concat([createValidPdf(1), padding]).toString('base64');
    const file = {
      type: 'input_file' as const,
      filename: 'note.pdf',
      file_data: 'data:application/pdf;base64,' + pdf,
    };
    const input: InputItem[] = [
      { role: 'user', content: 'Inspect my file' },
      { type: 'function_call', call_id: 'call_7', name: 'lookup', arguments: '{}' },
      {
        type: 'function_call_output',
        call_id: 'call_7',
        output: [
          { type: 'input_text', text: 'tool-result before' },
          file,
          { type: 'input_text', text: 'tool-result after' },
        ],
      },
    ];
    const submitted = convertInputToMessages(input);
    const formattedInputs = await prepareRemoteResponseFileMessages(input, submitted, {
      req: { config: {} } as ServerRequest,
      principal: { userId: 'owner', tenantId: 'tenant' },
      primaryConfig,
      recipients: mixed
        ? [
            primaryConfig,
            {
              provider: provider === Providers.OPENAI ? Providers.ANTHROPIC : Providers.OPENAI,
              model_parameters: { useResponsesApi: provider !== Providers.OPENAI },
            },
          ]
        : [primaryConfig],
      getOwnedFiles: jest.fn(),
      getStrategyFunctions: jest.fn(),
    });
    const { messages } = formatAgentMessages(formattedInputs);
    const bodies: Record<string, unknown>[] = [];
    const fetch = async (_url: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response('{}', { status: 400, headers: { 'Content-Type': 'application/json' } });
    };
    const options = { model, apiKey: 'fixture', streaming: false, maxRetries: 0 };
    const chat =
      provider === Providers.OPENAI
        ? initializeModel({
            provider,
            clientOptions: { ...options, useResponsesApi: true, configuration: { fetch } },
          })
        : initializeModel({ provider, clientOptions: { ...options, clientOptions: { fetch } } });
    const request = prepareProviderRequest({ model: chat, messages, provider });
    await chat.invoke(request.messages).catch(() => undefined);
    expect(bodies).toHaveLength(1);
    if (provider === Providers.OPENAI) {
      const turn = (bodies[0].input as { type: string; call_id?: string; output?: unknown }[]).find(
        (i) => i.type === 'function_call_output',
      );
      expect(turn?.call_id).toEqual('call_7');
      expect(turn?.output).toEqual([
        { type: 'input_text', text: 'tool-result before' },
        file,
        { type: 'input_text', text: 'tool-result after' },
      ]);
    } else {
      const turns = bodies[0].messages as { role: string; content: unknown[] }[];
      const turn = turns[turns.length - 1];
      expect(turn?.content).toEqual([
        expect.objectContaining({
          type: 'tool_result',
          tool_use_id: 'call_7',
          content: [
            { type: 'text', text: 'tool-result before' },
            expect.objectContaining({
              type: 'document',
              source: expect.objectContaining({ data: pdf }),
            }),
            { type: 'text', text: 'tool-result after' },
          ],
        }),
      ]);
    }
  },
);

it('says that a PDF could not be checked in time, and takes it on the next try', async () => {
  const spy = jest.spyOn(parser, 'parsePdfInProcess').mockRejectedValueOnce(busy);
  const data = `data:application/pdf;base64,${createValidPdf(4).toString('base64')}`;
  const part = { type: 'input_file', filename: 'late.pdf', file_data: data };
  const input = [{ role: 'user', content: [part] }];
  await expect(resolveRemoteInputFiles('responses', input, host())).rejects.toMatchObject({
    status: 503,
    code: 'file_check_unavailable',
    message: UNCHECKED,
  });
  const files = await resolveRemoteInputFiles('responses', input, host());
  expect(files?.get(part)).toMatchObject({ type: 'file' });
  spy.mockRestore();
});

it.each(['chat', 'responses'] as const)(
  'redacts file metadata lookup diagnostics on %s',
  async (protocol) => {
    const log = jest.spyOn(logger, 'error').mockImplementation(() => logger);
    try {
      const deps = host();
      const error = Object.assign(new Error('private-driver-diagnostic'), {
        status: 503,
        details: 'private-storage-location',
      });
      deps.getOwnedFiles.mockRejectedValue(error);
      const part =
        protocol === 'chat'
          ? { type: 'file', file: { file_id: 'f' } }
          : { type: 'input_file', file_id: 'f' };
      await expect(
        resolveRemoteInputFiles(protocol, [{ role: 'user', content: [part] }], deps),
      ).rejects.toMatchObject({
        status: 502,
        code: 'file_storage_unavailable',
        message: 'Document storage could not be read.',
      });
      expect(log).toHaveBeenCalledWith('[Remote file input] Metadata lookup failed', {
        type: 'Error',
        status: 503,
      });
      expect(JSON.stringify(log.mock.calls)).not.toContain('private-');
      expect(deps.getStrategyFunctions).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  },
);

it('cancels a pending uploaded document read with the execution signal', async () => {
  const abort = new AbortController();
  const { promise: started, resolve: opened } = Promise.withResolvers<AbortSignal>();
  const deps = host(Providers.GOOGLE);
  deps.getOwnedFiles.mockResolvedValue([
    {
      file_id: 'f',
      source: 'local',
      filepath: 'f.txt',
      filename: 'f.txt',
      type: 'text/plain',
      bytes: 5,
    },
  ]);
  const getDownloadStream = jest.fn(async (_req, _path, options: { signal: AbortSignal }) => {
    opened(options.signal);
    await new Promise<void>((_, reject) =>
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true }),
    );
    return Readable.from(['works']);
  });
  deps.getStrategyFunctions.mockReturnValue({ getDownloadStream });
  const reading = resolveRemoteInputFiles(
    'responses',
    [{ role: 'user', content: [{ type: 'input_file', file_id: 'f' }] }],
    { ...deps, signal: abort.signal },
  );
  const signal = await started;
  abort.abort();
  expect(signal.aborted).toBe(true);
  await expect(reading).rejects.toMatchObject({ message: 'Document request cancelled.' });
  expect(getDownloadStream).toHaveBeenCalledTimes(1);
});

describe('Responses owned input_image.file_id inputs', () => {
  const PNG_BYTES = Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
    'hex',
  );

  it('resolves owned input_image.file_id to an image_url data URL and enforces vision and magic bytes', async () => {
    const deps = host(Providers.AZURE);
    deps.getOwnedFiles.mockResolvedValue([
      {
        file_id: 'img-1',
        source: 'local',
        filepath: '/images/img-1.png',
        filename: 'screen.png',
        type: 'image/png',
        bytes: PNG_BYTES.length,
      },
    ]);
    deps.getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([PNG_BYTES])),
    });
    const input: InputItem[] = [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: 'Describe this' },
          { type: 'input_image', file_id: 'img-1', detail: 'high' },
        ],
      },
    ];
    const resolved = await resolveRemoteInputFiles('responses', input, deps);
    const messages = convertInputToMessages(input, 2, resolved);
    expect(messages[0].content).toEqual([
      { type: 'text', text: 'Describe this' },
      {
        type: 'image_url',
        image_url: {
          url: `data:image/png;base64,${PNG_BYTES.toString('base64')}`,
          detail: 'high',
        },
      },
    ]);
    // Persisted form uses placeholder without inline base64.
    expect(convertInputToMessages(input)[0].content).toEqual([
      { type: 'text', text: 'Describe this' },
      { type: 'text', text: '[Image]' },
    ]);

    // Missing/unowned file_id fails with 404.
    deps.getOwnedFiles.mockResolvedValueOnce([]);
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toMatchObject({
      status: 404,
    });

    // Spoofed bytes under a stored image file_id are rejected.
    deps.getStrategyFunctions.mockReturnValueOnce({
      getDownloadStream: jest.fn(async () => Readable.from([Buffer.from('<svg></svg>')])),
    });
    await expect(resolveRemoteInputFiles('responses', input, deps)).rejects.toThrow(
      /unsupported or invalid image format/i,
    );

    // Vision disabled rejects input_image.file_id before storage access.
    const noVisionConfig = {
      endpoints: {
        custom: [
          {
            name: 'custom-no-vision',
            apiKey: 'k',
            baseURL: 'https://x.test',
            models: { default: ['m'] },
            vision: false,
          },
        ],
      },
    } as ServerRequest['config'];
    const noVisionDeps = host('custom-no-vision' as Providers, noVisionConfig);
    await expect(resolveRemoteInputFiles('responses', input, noVisionDeps)).rejects.toThrow(
      /does not support image input/i,
    );
    expect(noVisionDeps.getOwnedFiles).not.toHaveBeenCalled();

    // Agent-level text_only / initialized vision:false rejects image input even when endpoint allows vision.
    const textOnlyRecipient = {
      endpoint: Providers.OPENAI,
      provider: Providers.OPENAI,
      vision: false,
      text_only: true,
      model_parameters: {},
    };
    const textOnlyDeps = {
      ...host(Providers.OPENAI),
      primaryConfig: textOnlyRecipient,
      recipients: [textOnlyRecipient],
    } satisfies FileInputHost;
    await expect(resolveRemoteInputFiles('responses', input, textOnlyDeps)).rejects.toThrow(
      /does not support image input/i,
    );
    expect(textOnlyDeps.getOwnedFiles).not.toHaveBeenCalled();

    // Direct Anthropic on Vertex enforces 5 MiB; named Anthropic gateways have no built-in limit.
    const sixMiBPng = Buffer.alloc(6 * 1024 * 1024);
    PNG_BYTES.copy(sixMiBPng);
    const bigInput: InputItem[] = [
      {
        role: 'user',
        content: [{ type: 'input_image', file_id: 'img-big' }],
      },
    ];
    const makeBigImageHost = (
      primary: FileInputHost['primaryConfig'],
      config?: ServerRequest['config'],
    ) => {
      const deps = {
        ...host(Providers.ANTHROPIC, config),
        primaryConfig: primary,
        recipients: [primary],
      } satisfies FileInputHost;
      deps.getOwnedFiles.mockResolvedValue([
        {
          file_id: 'img-big',
          source: 'local',
          filepath: '/images/img-big.png',
          filename: 'big.png',
          type: 'image/png',
          bytes: sixMiBPng.length,
        },
      ]);
      deps.getStrategyFunctions.mockReturnValue({
        getDownloadStream: jest.fn(async () => Readable.from([sixMiBPng])),
      });
      return deps;
    };

    const vertexAnthropicDeps = makeBigImageHost(
      { endpoint: 'anthropic', provider: Providers.ANTHROPIC, model_parameters: {} },
      {
        endpoints: { anthropic: { vertexConfig: { enabled: true, region: 'global' } } },
      } as unknown as ServerRequest['config'],
    );
    await expect(
      resolveRemoteInputFiles('responses', bigInput, vertexAnthropicDeps),
    ).rejects.toMatchObject({
      status: 413,
      message: expect.stringMatching(/5 MB limit/i),
    });

    // Multi-agent handoff: OpenAI primary with an Anthropic-on-Vertex handoff reports the lowest 5 MB limit without downloading.
    const openAIPrimary = { endpoint: 'openAI', provider: Providers.OPENAI, model_parameters: {} };
    const vertexHandoff = {
      endpoint: 'anthropic',
      provider: Providers.ANTHROPIC,
      model_parameters: {},
    };
    const handoffStream = jest.fn(async () => Readable.from([sixMiBPng]));
    const handoffVertexDeps = {
      ...makeBigImageHost(openAIPrimary, {
        endpoints: { anthropic: { vertexConfig: { enabled: true, region: 'global' } } },
      } as unknown as ServerRequest['config']),
      recipients: [openAIPrimary, vertexHandoff],
    } satisfies FileInputHost;
    handoffVertexDeps.getStrategyFunctions.mockReturnValue({ getDownloadStream: handoffStream });
    await expect(
      resolveRemoteInputFiles('responses', bigInput, handoffVertexDeps),
    ).rejects.toMatchObject({
      status: 413,
      message: expect.stringMatching(/5 MB limit/i),
    });
    expect(handoffStream).not.toHaveBeenCalled();

    const customAnthropic = {
      endpoint: 'MyAnthropic',
      provider: Providers.ANTHROPIC,
      model_parameters: {},
    };
    const customAnthropicDeps = makeBigImageHost(customAnthropic);
    await expect(
      resolveRemoteInputFiles('responses', bigInput, customAnthropicDeps),
    ).resolves.toBeDefined();

    const customLimitedDeps = makeBigImageHost(customAnthropic, {
      fileConfig: { endpoints: { MyAnthropic: { fileSizeLimit: 4 } } },
    } as unknown as ServerRequest['config']);
    await expect(resolveRemoteInputFiles('responses', bigInput, customLimitedDeps)).rejects.toThrow(
      /exceeds the size limit/i,
    );

    // Converted stored images retain metadata.routingMimeType for endpoint allowlist checks.
    const WEBP_BYTES = Buffer.from('524946461000000057454250565038200400000000000000', 'hex');
    const pngOnlyConfig = {
      fileConfig: {
        endpoints: {
          openAI: {
            supportedMimeTypes: ['^image/png$'],
          },
        },
      },
    } as unknown as ServerRequest['config'];
    const convertedDeps = host(Providers.OPENAI, pngOnlyConfig);
    convertedDeps.getOwnedFiles.mockResolvedValue([
      {
        file_id: 'img-webp',
        source: 'local',
        filepath: '/images/img-webp.webp',
        filename: 'shot.webp',
        type: 'image/webp',
        bytes: WEBP_BYTES.length,
        metadata: { routingMimeType: 'image/png' },
      },
    ]);
    convertedDeps.getStrategyFunctions.mockReturnValue({
      getDownloadStream: jest.fn(async () => Readable.from([WEBP_BYTES])),
    });
    const convertedInput: InputItem[] = [
      {
        role: 'user',
        content: [{ type: 'input_image', file_id: 'img-webp' }],
      },
    ];
    const resolvedConverted = await resolveRemoteInputFiles(
      'responses',
      convertedInput,
      convertedDeps,
    );
    const convertedMessages = convertInputToMessages(convertedInput, 2, resolvedConverted);
    expect(convertedMessages[0].content).toEqual([
      {
        type: 'image_url',
        image_url: {
          url: `data:image/webp;base64,${WEBP_BYTES.toString('base64')}`,
          detail: 'auto',
        },
      },
    ]);
  });
});
