import { ErrorTypes } from 'librechat-data-provider';
import type {
  AssertResumeRuntimeContentAllowedInput,
  ResumeContentProtectionDependencies,
  ResumeRuntimeContentProtectionDependencies,
} from './protection';
import {
  assertResumeContentAllowed,
  getUserFacingResumeError,
  assertResumeRuntimeContentAllowed,
} from './protection';
import {
  assertAgentAttachmentLimits,
  AgentAttachmentLimitError,
  isModelBoundAttachmentFile,
} from '../attachments';
import { PreflightError, getMCPFailureText } from '~/agents/authority/readiness';
import { RunGrantPolicyError } from '~/agents/authority/policy';
import { RunRefusal } from '~/agents/events/subject';

const user = {
  id: 'user-1',
  role: 'USER',
  email: 'user@example.com',
  emailVerified: true,
  provider: 'local',
} as AssertResumeRuntimeContentAllowedInput['user'];

function createDependencies(): ResumeRuntimeContentProtectionDependencies & {
  getAgentCheckpointer: jest.Mock;
  getMessages: jest.Mock;
  getFiles: jest.Mock;
} {
  return {
    getAgentCheckpointer: jest.fn(),
    getMessages: jest.fn().mockResolvedValue([]),
    getFiles: jest.fn().mockResolvedValue([]),
  };
}

function createInput(appConfig: unknown): AssertResumeRuntimeContentAllowedInput {
  return {
    appConfig: appConfig as AssertResumeRuntimeContentAllowedInput['appConfig'],
    conversationId: 'conversation-1',
    targetMessageId: null,
    user,
    storedMessages: [],
    seedContent: [],
    liveFiles: [],
    isTemporary: true,
    agents: [],
    files: [],
  };
}

describe('assertResumeRuntimeContentAllowed', () => {
  it('reports locator failures from restored HITL content through its dependencies', async () => {
    const onTraversalFailure = jest.fn();
    const dependencies = { ...createDependencies(), onTraversalFailure };
    dependencies.getFiles.mockResolvedValue([{ file_id: 'owned', filename: 'safe.txt' }]);
    const input = createInput({
      filters: { files: { pii: { fields: ['name'], starterPatterns: ['sk_prefix'] } } },
    });
    await expect(
      assertResumeRuntimeContentAllowed(
        {
          ...input,
          storedMessages: [
            {
              messageId: 'source-message',
              isCreatedByUser: true,
              role: 'user',
              files: [{ file_id: 'owned' }],
              content: Array.from({ length: 4200 }, () => ({ type: 'text', text: 'safe' })),
            },
          ],
        },
        dependencies,
      ),
    ).rejects.toMatchObject({ code: 'content_filter_uninspectable' });
    expect(onTraversalFailure).toHaveBeenCalledWith(
      expect.objectContaining({
        operation: 'omit_resolved_file_locators',
        reason: 'array_length',
        messageCount: 1,
        resolvedFileCount: 1,
      }),
    );
  });

  it.each([
    { filters: { prompts: { pii: {} } } },
    {
      filters: {
        messages: {
          pii: { starterPatterns: [] },
          unattributedAssistantContent: 'inspect' as const,
        },
      },
    },
  ])(
    'reads only checkpoint state for unrelated or inert temporary policy %#',
    async (appConfig) => {
      const dependencies = createDependencies();

      await expect(
        assertResumeRuntimeContentAllowed(createInput(appConfig), dependencies),
      ).resolves.toEqual({ resolvedFiles: [], checkpointFiles: [] });
      expect(dependencies.getAgentCheckpointer).toHaveBeenCalledTimes(1);
      expect(dependencies.getMessages).not.toHaveBeenCalled();
      expect(dependencies.getFiles).not.toHaveBeenCalled();
    },
  );

  it('charges retained fallback text after settings change, using owner-hydrated records', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [{ role: 'human', additional_kwargs: { sourceMessageId: 'source-message' } }],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([
      { messageId: 'source-message', files: [{ file_id: 'fallback-file' }] },
    ]);
    const storedFile = {
      file_id: 'fallback-file',
      filename: 'sales.csv',
      type: 'text/csv',
      source: 'local',
      bytes: 20,
      text: 'region,total',
      llmDeliveryPath: 'none',
      metadata: { destinationChosen: false },
    };
    dependencies.getFiles.mockResolvedValue([storedFile]);
    const input = {
      ...createInput({ fileConfig: { textFallbackWithoutTools: false } }),
      isTemporary: false,
    };
    const projection = await assertResumeRuntimeContentAllowed(input, dependencies);
    expect(projection.checkpointFiles).toEqual([{ ...storedFile, llmDeliveryPath: 'text' }]);
    expect(storedFile.llmDeliveryPath).toBe('none');
    expect(() =>
      assertAgentAttachmentLimits({
        attachments: projection.checkpointFiles.filter(isModelBoundAttachmentFile),
        fileConfig: { fileContextCharLimit: 3 },
        endpoint: 'openAI',
      }),
    ).toThrow(AgentAttachmentLimitError);
    expect(dependencies.getFiles).toHaveBeenCalledTimes(1);
  });

  it('hydrates checkpoint-bound files when content filters are inactive', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'source-message' },
              },
            ],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([
      {
        messageId: 'source-message',
        files: [{ file_id: 'historical-file' }],
        attachments: [{ file_id: 'display-only-file' }],
      },
      {
        messageId: 'pre-summary-message',
        files: [{ file_id: 'pre-summary-file' }],
      },
    ]);
    dependencies.getFiles.mockResolvedValue([
      {
        file_id: 'historical-file',
        filename: 'history.txt',
        source: 'text',
        type: 'text/plain',
        text: 'historical context',
      },
    ]);
    const input = { ...createInput({}), isTemporary: false };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [expect.objectContaining({ file_id: 'historical-file' })],
    });
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
    expect(dependencies.getFiles).toHaveBeenCalledWith(
      { file_id: { $in: ['historical-file'] }, user: 'user-1' },
      {},
      {},
    );
  });

  it('reuses supplied checkpoint source rows when content filters are inactive', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'source-message' },
              },
            ],
          },
        },
      }),
    });
    const resolvedFile = {
      file_id: 'historical-file',
      filename: 'history.txt',
      source: 'text',
      type: 'text/plain',
      text: 'historical context',
    };
    dependencies.getFiles.mockResolvedValue([resolvedFile]);
    const input = {
      ...createInput({}),
      isTemporary: false,
      storedMessages: [
        {
          messageId: 'source-message',
          files: [{ file_id: 'historical-file' }],
        },
      ],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [resolvedFile],
    });
    expect(dependencies.getMessages).not.toHaveBeenCalled();
    expect(dependencies.getFiles).toHaveBeenCalledTimes(1);
  });

  it('hydrates files from every checkpoint source in plural lineage', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageIds: ['source-one', 'source-two'] },
              },
            ],
          },
        },
      }),
    });
    const resolvedFiles = [
      { file_id: 'file-one', filename: 'one.txt', source: 'text', type: 'text/plain' },
      { file_id: 'file-two', filename: 'two.txt', source: 'text', type: 'text/plain' },
    ];
    dependencies.getFiles.mockResolvedValue(resolvedFiles);
    const input = {
      ...createInput({}),
      isTemporary: false,
      storedMessages: [
        { messageId: 'source-one', files: [{ file_id: 'file-one' }] },
        { messageId: 'source-two', files: [{ file_id: 'file-two' }] },
      ],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: resolvedFiles,
    });
    expect(dependencies.getMessages).not.toHaveBeenCalled();
    expect(dependencies.getFiles).toHaveBeenCalledWith(
      { file_id: { $in: ['file-one', 'file-two'] }, user: 'user-1' },
      {},
      {},
    );
  });

  it('hydrates files from user and tool checkpoint provenance lineage', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: {
                  provenance: {
                    parts: [
                      { attribution: 'user', sourceMessageId: 'source-user' },
                      { attribution: 'tool', sourceMessageId: 'source-tool' },
                      { attribution: 'synthetic', sourceMessageId: 'source-synthetic' },
                    ],
                  },
                },
              },
            ],
          },
        },
      }),
    });
    const resolvedFiles = [
      { file_id: 'file-user', filename: 'user.txt', source: 'text', type: 'text/plain' },
      { file_id: 'file-tool', filename: 'tool.txt', source: 'text', type: 'text/plain' },
    ];
    dependencies.getFiles.mockResolvedValue(resolvedFiles);
    const input = {
      ...createInput({}),
      storedMessages: [
        { messageId: 'source-user', files: [{ file_id: 'file-user' }] },
        { messageId: 'source-tool', files: [{ file_id: 'file-tool' }] },
      ],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: resolvedFiles,
    });
  });

  it('rejects a checkpoint source message that can no longer be loaded', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'deleted-source' },
              },
            ],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([]);

    await expect(assertResumeRuntimeContentAllowed(createInput({}), dependencies)).rejects.toThrow(
      'checkpoint source message is no longer available',
    );
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
  });

  it('resolves earlier-turn checkpoint sources in a temporary chat', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'earlier-turn' },
              },
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'paused-turn' },
              },
            ],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([
      { messageId: 'earlier-turn', isCreatedByUser: true, role: 'user', text: 'hi' },
      { messageId: 'paused-turn', isCreatedByUser: true, role: 'user', text: 'ask me' },
    ]);
    const input = {
      ...createInput({}),
      isTemporary: true,
      storedMessages: [{ messageId: 'paused-turn', isCreatedByUser: true, role: 'user' }],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [],
    });
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
    expect(dependencies.getFiles).not.toHaveBeenCalled();
  });

  it('hydrates earlier-turn attachment files in a temporary chat', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'earlier-turn' },
              },
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'paused-turn' },
              },
            ],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([
      {
        messageId: 'earlier-turn',
        isCreatedByUser: true,
        role: 'user',
        text: 'see attached',
        files: [{ file_id: 'earlier-file' }],
      },
      { messageId: 'paused-turn', isCreatedByUser: true, role: 'user', text: 'ask me' },
    ]);
    const resolvedFile = {
      file_id: 'earlier-file',
      filename: 'earlier.txt',
      source: 'text',
      type: 'text/plain',
      text: 'earlier context',
    };
    dependencies.getFiles.mockResolvedValue([resolvedFile]);
    const input = {
      ...createInput({}),
      isTemporary: true,
      storedMessages: [{ messageId: 'paused-turn', isCreatedByUser: true, role: 'user' }],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [resolvedFile],
    });
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
    expect(dependencies.getFiles).toHaveBeenCalledWith(
      { file_id: { $in: ['earlier-file'] }, user: 'user-1' },
      {},
      {},
    );
  });

  it('resolves earlier-turn checkpoint sources when only a skill policy is active', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'earlier-turn' },
              },
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'paused-turn' },
              },
            ],
          },
        },
      }),
    });
    dependencies.getMessages.mockResolvedValue([
      { messageId: 'earlier-turn', isCreatedByUser: true, role: 'user', text: 'hi' },
      { messageId: 'paused-turn', isCreatedByUser: true, role: 'user', text: 'ask me' },
    ]);
    const input = {
      ...createInput({
        filters: {
          skills: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
            },
          },
        },
      }),
      isTemporary: true,
      storedMessages: [{ messageId: 'paused-turn', isCreatedByUser: true, role: 'user' }],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [],
    });
    expect(dependencies.getAgentCheckpointer).toHaveBeenCalledTimes(1);
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
  });

  it('preserves repeated steer file injections in checkpoint projection', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'assistant',
                content: [
                  { type: 'steer', files: [{ file_id: 'repeated-file' }] },
                  { type: 'steer', files: [{ file_id: 'repeated-file' }] },
                ],
              },
            ],
          },
        },
      }),
    });
    const resolvedFile = {
      file_id: 'repeated-file',
      filename: 'repeat.txt',
      source: 'text',
      type: 'text/plain',
      text: 'repeated context',
    };
    dependencies.getFiles.mockResolvedValue([resolvedFile]);

    await expect(assertResumeRuntimeContentAllowed(createInput({}), dependencies)).resolves.toEqual(
      {
        resolvedFiles: [],
        checkpointFiles: [resolvedFile, resolvedFile],
      },
    );
  });

  it.each([
    ['is gone', []],
    [
      'is being deleted',
      [{ file_id: 'deleted-file', storageOperations: { deletionPending: true } }],
    ],
  ])('rejects a checkpoint file reference whose file %s', async (_name, files) => {
    const dependencies = createDependencies();
    dependencies.getFiles.mockResolvedValue(files);
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [{ role: 'human', files: [{ file_id: 'deleted-file' }] }],
          },
        },
      }),
    });

    await expect(
      assertResumeRuntimeContentAllowed(createInput({}), dependencies),
    ).rejects.toMatchObject({
      name: 'AttachmentObjectNotFoundError',
      fileId: 'deleted-file',
    });
  });

  it.each([
    ['goes on without a file that was gone before the run paused', [], undefined],
    ['refuses a file it had, though no message names it any more', ['trashed'], 'trashed'],
  ])('with the list of a pause, %s', async (_name, pausedFileIds, fileId) => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: { messages: [{ role: 'human', files: [{ file_id: 'long-gone' }] }] },
        },
      }),
    });
    const input = { ...createInput({}), pausedFileIds };
    const result = assertResumeRuntimeContentAllowed(input, dependencies);
    if (fileId) await expect(result).rejects.toMatchObject({ fileId });
    else await expect(result).resolves.toMatchObject({ checkpointFiles: [] });
  });

  it('refuses a file it had that the chat leaves out since', async () => {
    const dependencies = createDependencies();
    dependencies.getFiles.mockResolvedValue([{ file_id: 'kept' }, { file_id: 'left-out' }]);
    const input = { ...createInput({}), excludedFiles: ['left-out'] };
    const check = (pausedFileIds?: string[]) =>
      assertResumeRuntimeContentAllowed({ ...input, pausedFileIds }, dependencies);
    await expect(check(['kept', 'left-out'])).rejects.toMatchObject({ fileId: 'left-out' });
    await expect(check(['kept'])).resolves.toBeDefined();
    await expect(check()).resolves.toBeDefined();
  });

  it('checks initialized agent content without loading checkpoint history', async () => {
    const dependencies = createDependencies();
    const input = {
      ...createInput({
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
            },
          },
        },
      }),
      agents: [{ instructions: 'Runtime PRIVATE-INSTRUCTION' }],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'agent_instruction', field: 'instructions' },
    });
    expect(dependencies.getAgentCheckpointer).not.toHaveBeenCalled();
  });

  it('rechecks checkpoint user content for an active message policy', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [{ role: 'human', content: 'Checkpoint PRIVATE-MESSAGE' }],
          },
        },
      }),
    });
    const input = createInput({
      filters: {
        messages: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
          },
        },
      },
    });

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'message' },
    });
    expect(dependencies.getAgentCheckpointer).toHaveBeenCalledTimes(1);
    expect(dependencies.getMessages).toHaveBeenCalledWith({
      conversationId: 'conversation-1',
      user: 'user-1',
    });
  });

  it('does not apply messages policy to checkpoint or seed assistant output', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [{ role: 'assistant', content: 'Checkpoint PRIVATE-ASSISTANT' }],
          },
        },
      }),
    });
    const input = {
      ...createInput({
        filters: {
          messages: {
            pii: {
              fields: ['content_part'],
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
            },
          },
        },
      }),
      seedContent: [{ type: 'text', text: 'Seed PRIVATE-ASSISTANT' }],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [],
      checkpointFiles: [],
    });
  });

  it('returns owner-hydrated resume files for the frozen model callback', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue(null),
    });
    const resolvedFile = {
      file_id: 'resume-file',
      filename: 'resume.txt',
      type: 'text/plain',
      text: 'Safe resume file content',
    };
    dependencies.getFiles.mockResolvedValue([resolvedFile]);
    const input = {
      ...createInput({
        filters: {
          files: {
            pii: {
              fields: ['extracted_text'],
              starterPatterns: [],
              uninspectable: 'block' as const,
            },
          },
        },
      }),
      storedMessages: [
        {
          messageId: 'resume-message',
          role: 'user',
          isCreatedByUser: true,
          text: 'Use the resume file',
          files: [{ file_id: 'resume-file' }],
        },
      ],
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [resolvedFile],
      checkpointFiles: [],
    });
  });

  it('reuses active-policy message and file hydration for checkpoint projection', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'human',
                additional_kwargs: { sourceMessageId: 'source-message' },
              },
            ],
          },
        },
      }),
    });
    const resolvedFile = {
      file_id: 'historical-file',
      filename: 'history.txt',
      type: 'text/plain',
      text: 'Safe historical context',
    };
    dependencies.getMessages.mockResolvedValue([
      {
        messageId: 'source-message',
        role: 'user',
        isCreatedByUser: true,
        text: 'Use the historical file',
        files: [{ file_id: 'historical-file' }],
      },
    ]);
    dependencies.getFiles.mockResolvedValue([resolvedFile]);
    const input = {
      ...createInput({
        filters: {
          files: {
            pii: {
              fields: ['extracted_text'],
              starterPatterns: [],
              uninspectable: 'block' as const,
            },
          },
        },
      }),
      targetMessageId: 'source-message',
      isTemporary: false,
    };

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).resolves.toEqual({
      resolvedFiles: [resolvedFile],
      checkpointFiles: [resolvedFile],
    });
    expect(dependencies.getMessages).toHaveBeenCalledTimes(1);
    expect(dependencies.getFiles).toHaveBeenCalledTimes(1);
  });

  it('retains toolArguments coverage for checkpoint assistant tool calls', async () => {
    const dependencies = createDependencies();
    dependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue({
        checkpoint: {
          channel_values: {
            messages: [
              {
                role: 'assistant',
                tool_calls: [{ name: 'lookup', args: 'PRIVATE-ARGUMENT' }],
              },
            ],
          },
        },
      }),
    });
    const input = createInput({
      filters: {
        toolArguments: {
          pii: {
            fields: ['arguments'],
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-ARGUMENT' }],
          },
        },
      },
    });

    await expect(assertResumeRuntimeContentAllowed(input, dependencies)).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'tool_argument', field: 'arguments' },
    });
  });

  it('applies live ask answers only to the exact answer message field', async () => {
    const pattern = [{ id: 'private', label: 'private', regex: 'PRIVATE-ANSWER' }];
    const contentPartDependencies = createDependencies();
    contentPartDependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue(null),
    });
    const contentPartInput: AssertResumeRuntimeContentAllowedInput = {
      ...createInput({
        filters: {
          messages: {
            pii: { fields: ['content_part'], starterPatterns: [], customPatterns: pattern },
          },
        },
      }),
      resumeValue: { answer: 'PRIVATE-ANSWER' },
    };

    await expect(
      assertResumeRuntimeContentAllowed(contentPartInput, contentPartDependencies),
    ).resolves.toEqual({ resolvedFiles: [], checkpointFiles: [] });

    const answerDependencies = createDependencies();
    answerDependencies.getAgentCheckpointer.mockResolvedValue({
      getTuple: jest.fn().mockResolvedValue(null),
    });
    const answerInput: AssertResumeRuntimeContentAllowedInput = {
      ...contentPartInput,
      appConfig: createInput({
        filters: {
          messages: {
            pii: { fields: ['answer'], starterPatterns: [], customPatterns: pattern },
          },
        },
      }).appConfig,
    };

    await expect(
      assertResumeRuntimeContentAllowed(answerInput, answerDependencies),
    ).rejects.toMatchObject({
      code: 'content_filter_block',
      body: { source: 'message', field: 'answer' },
    });
  });

  it.each([
    ['chose nothing', {}, true, 'person'],
    ['chose nothing, for an event of an API key', {}, false, 'key'],
    ['chose read, for an event of an API key', { memory_access: 'read' }, true, 'key'],
    ['chose none', { memory_access: 'none' }, false, 'person'],
    [
      'chose none and kept the tool',
      { memory_access: 'none', tools: ['memory'] },
      false,
      undefined,
    ],
  ])('checks the memories of an agent whose owner %s', async (_name, agent, isRead, reader) => {
    const dependencies: ResumeContentProtectionDependencies = {
      ...createDependencies(),
      checkAccess: jest.fn().mockResolvedValue(true),
      getAgent: jest.fn(),
      getActions: jest.fn().mockResolvedValue([]),
      getUserMemories: jest.fn().mockResolvedValue([{ key: 'note', value: 'PRIVATE-NOTE' }]),
      getRoleByName: jest.fn(),
      openActionMetadata: jest.fn(),
      canAccessAgent: jest.fn().mockResolvedValue(true),
    };
    const pii = {
      starterPatterns: [],
      customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
    };
    const input = {
      appConfig: {
        memory: { personalize: true },
        endpoints: { agents: { capabilities: ['memory'] } },
        filters: { memories: { pii } },
      },
      endpointOption: {
        agent: Promise.resolve({ id: 'agent-1', provider: 'openai', model: 'm', ...agent }),
      },
      conversationId: 'conversation-1',
      targetMessageId: null,
      user,
      storedMessages: [],
      seedContent: [],
      liveFiles: [],
      reader,
    } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

    const checked = assertResumeContentAllowed(input, dependencies);
    await (isRead
      ? expect(checked).rejects.toMatchObject({ code: 'content_filter_block' })
      : expect(checked).resolves.toBeUndefined());
    expect(dependencies.getUserMemories).toHaveBeenCalledTimes(isRead ? 1 : 0);
  });

  it('does not load inactive action or memory siblings of an active agent policy', async () => {
    const dependencies: ResumeContentProtectionDependencies = {
      ...createDependencies(),
      checkAccess: jest.fn(),
      getAgent: jest.fn(),
      getActions: jest.fn().mockRejectedValue(new Error('inactive action policy was loaded')),
      getUserMemories: jest.fn().mockRejectedValue(new Error('inactive memory policy was loaded')),
      getRoleByName: jest.fn(),
      openActionMetadata: jest.fn().mockRejectedValue(new Error('inactive metadata was decrypted')),
      canAccessAgent: jest.fn().mockResolvedValue(true),
    };
    const input = {
      appConfig: {
        filters: {
          agentInstructions: {
            pii: {
              starterPatterns: [],
              customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
            },
          },
          actionMetadata: { pii: { starterPatterns: [] } },
          toolArguments: { pii: { starterPatterns: [] } },
          memories: { pii: { starterPatterns: [] } },
        },
      },
      endpointOption: {
        agent: Promise.resolve({
          id: 'agent-1',
          provider: 'openai',
          model: 'test-model',
          instructions: 'Safe instructions',
          tools: ['lookup_action_example'],
        }),
      },
      conversationId: 'conversation-1',
      targetMessageId: null,
      user,
      storedMessages: [],
      seedContent: [],
      liveFiles: [],
      isTemporary: true,
    } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

    await expect(assertResumeContentAllowed(input, dependencies)).resolves.toBeUndefined();
    expect(dependencies.getActions).not.toHaveBeenCalled();
    expect(dependencies.getUserMemories).not.toHaveBeenCalled();
    expect(dependencies.openActionMetadata).not.toHaveBeenCalled();
  });

  describe('linked agent instructions', () => {
    const basePolicyDependencies = (): ResumeContentProtectionDependencies => ({
      ...createDependencies(),
      checkAccess: jest.fn().mockResolvedValue(false),
      getAgent: jest.fn(),
      getActions: jest.fn().mockResolvedValue([]),
      getUserMemories: jest.fn().mockResolvedValue([]),
      getRoleByName: jest.fn(),
      openActionMetadata: jest.fn(),
      canAccessAgent: jest.fn().mockResolvedValue(true),
    });
    const agentInstructionsPolicy = {
      filters: {
        agentInstructions: {
          pii: {
            starterPatterns: [],
            customPatterns: [{ id: 'private', label: 'private', regex: 'PRIVATE-[A-Z]+' }],
          },
        },
      },
    };

    it('rejects a stored inline instructions field that trips the policy when there is no link', async () => {
      const input = {
        appConfig: agentInstructionsPolicy,
        endpointOption: {
          agent: Promise.resolve({
            id: 'agent-1',
            provider: 'openai',
            model: 'test-model',
            instructions: 'Contains PRIVATE-INSTRUCTION marker',
          }),
        },
        conversationId: 'conversation-1',
        targetMessageId: null,
        user,
        storedMessages: [],
        seedContent: [],
        liveFiles: [],
        isTemporary: true,
      } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

      await expect(
        assertResumeContentAllowed(input, basePolicyDependencies()),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: { source: 'agent_instruction', field: 'instructions' },
      });
    });

    it('excludes the stored inline instructions from the same scan when the agent has a valid instructionsPrompt link', async () => {
      const input = {
        appConfig: agentInstructionsPolicy,
        endpointOption: {
          agent: Promise.resolve({
            id: 'agent-1',
            provider: 'openai',
            model: 'test-model',
            instructions: 'Contains PRIVATE-INSTRUCTION marker',
            instructionsPrompt: {
              source: 'native',
              groupId: 'group-1',
              selection: { type: 'production' },
            },
          }),
        },
        conversationId: 'conversation-1',
        targetMessageId: null,
        user,
        storedMessages: [],
        seedContent: [],
        liveFiles: [],
        isTemporary: true,
      } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

      await expect(
        assertResumeContentAllowed(input, basePolicyDependencies()),
      ).resolves.toBeUndefined();
    });

    it('excludes the stored inline instructions from the same scan when the agent has a valid Langfuse instructionsPrompt link', async () => {
      const input = {
        appConfig: agentInstructionsPolicy,
        endpointOption: {
          agent: Promise.resolve({
            id: 'agent-1',
            provider: 'openai',
            model: 'test-model',
            instructions: 'Contains PRIVATE-INSTRUCTION marker',
            instructionsPrompt: {
              source: 'langfuse',
              groupId: 'group-1',
              selection: { type: 'production' },
            },
          }),
        },
        conversationId: 'conversation-1',
        targetMessageId: null,
        user,
        storedMessages: [],
        seedContent: [],
        liveFiles: [],
        isTemporary: true,
      } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

      await expect(
        assertResumeContentAllowed(input, basePolicyDependencies()),
      ).resolves.toBeUndefined();
    });

    it('still inspects a restricted-stub link as no link — the stub carries no groupId to trust', async () => {
      const input = {
        appConfig: agentInstructionsPolicy,
        endpointOption: {
          agent: Promise.resolve({
            id: 'agent-1',
            provider: 'openai',
            model: 'test-model',
            instructions: 'Contains PRIVATE-INSTRUCTION marker',
            instructionsPrompt: { source: 'native', restricted: true },
          }),
        },
        conversationId: 'conversation-1',
        targetMessageId: null,
        user,
        storedMessages: [],
        seedContent: [],
        liveFiles: [],
        isTemporary: true,
      } as unknown as Parameters<typeof assertResumeContentAllowed>[0];

      await expect(
        assertResumeContentAllowed(input, basePolicyDependencies()),
      ).rejects.toMatchObject({
        code: 'content_filter_block',
        body: { source: 'agent_instruction', field: 'instructions' },
      });
    });
  });
});

describe('getUserFacingResumeError', () => {
  const open = undefined;
  const guarded = {
    filters: { files: { pii: { fields: ['name'], starterPatterns: ['sk_prefix'] } } },
  } as Parameters<typeof getUserFacingResumeError>[1];

  it('tells an ordinary failure in its own words, and in the generic sentence where text is withheld', () => {
    const error = new Error('checkpoint could not be read');
    expect(getUserFacingResumeError(error, open)).toBe('checkpoint could not be read');
    const generic = '{"type":"host_error","message":"Resume failed"}';
    expect(getUserFacingResumeError(error, guarded)).toBe(generic);
    expect(getUserFacingResumeError(null, open)).toBe(generic);
  });

  it('removes keys from the text of a failure', () => {
    const error = new Error('401 Invalid key AIzaMADEUP-0000000000000 for gemini-pro');
    expect(getUserFacingResumeError(error, open)).toBe(
      '401 Invalid key AIza[REDACTED] for gemini-pro',
    );
  });

  it.each(['ended', 'binding_mismatch', 'provider_missing', 'rbac_denied', 'blocked'] as const)(
    'tells a resume its subscription refused (%s) by the code the client has words for',
    (refusal) => {
      const error = new RunRefusal(refusal, 'agent_1');
      const told = JSON.stringify({ type: ErrorTypes.SUBSCRIPTION_RUN_REFUSED });
      expect(getUserFacingResumeError(error, open)).toBe(told);
      // The same under a content policy: the code is one fixed word.
      expect(getUserFacingResumeError(error, guarded)).toBe(told);
      // Never the refusal's own message, whose code is the run record's, or an MCP status.
      expect(told).not.toContain(refusal);
      expect(told).not.toContain('mcp_');
    },
  );

  it("tells the same grant failure in its own words when it is a schedule's or an MCP server's", () => {
    const error = new RunGrantPolicyError('binding_mismatch', 'server-a', 'agent_1');
    expect(JSON.parse(getUserFacingResumeError(error, open))).toEqual({
      type: ErrorTypes.HOST_ERROR,
      code: 'mcp_reauth_required',
      message: 'mcp_reauth_required',
    });
    expect(getUserFacingResumeError(error, guarded)).toBe(
      '{"type":"host_error","message":"Resume failed"}',
    );
  });

  it('tells a resume refused over an MCP sign-in as that card, also under a content policy', () => {
    const error = new PreflightError([
      { server: 'calendar', status: 'mcp_reauth_required', signInRefused: true },
    ]);
    const told = getMCPFailureText(error);
    expect(told).toContain('"type":"mcp_sign_in_refused","servers":["calendar"]');
    expect(getUserFacingResumeError(error, open)).toBe(told);
    expect(getUserFacingResumeError(error, guarded)).toBe(told);
  });

  it('does not take an error that only borrows the name for a refusal', () => {
    const borrowed = Object.assign(new Error('not a refusal'), { name: 'RunRefusal' });
    expect(getUserFacingResumeError(borrowed, open)).toBe('not a refusal');
  });
});
