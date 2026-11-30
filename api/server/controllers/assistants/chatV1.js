const { v4 } = require('uuid');
const { sleep } = require('@librechat/agents');
const { logger } = require('@librechat/data-schemas');
const {
  sendEvent,
  countTokens,
  checkBalance,
  createBalanceReservations,
  getBalanceConfig,
  getSafeErrorText,
  getModelMaxTokens,
  getTransactionsConfig,
  ATTACHMENT_ONLY_TEXT,
  isContentFilterError,
  hasActiveFilePolicy,
  preflightAssistantRunContent,
  reportLocatorTraversalFailure,
  preflightAssistantUserMessageContent,
  settleAssistantFinal,
  resolveAssistantProjectTurn,
  joinChatProjectInstructions,
  applyForcedTemporaryRequest,
  createRecoveryClaim,
  getAssistantRun,
  assistantConversationId,
  assistantHistoryFiles,
  assistantThreadMessages,
  prepareAssistantHistory,
  initializeAssistantHistory,
  startAssistantHistory,
} = require('@librechat/api');
const {
  Time,
  Constants,
  RunStatus,
  CacheKeys,
  VisionModes,
  ContentTypes,
  EModelEndpoint,
  ViolationTypes,
  ImageVisionTool,
  checkOpenAIStorage,
  AssistantStreamEvents,
} = require('librechat-data-provider');
const {
  initThread,
  recordUsage,
  saveUserMessage,
  saveCutOffReply,
  checkMessageGaps,
  addThreadMetadata,
  saveAssistantMessage,
} = require('~/server/services/Threads');
const { runAssistant, createOnTextProgress } = require('~/server/services/AssistantService');
const validateAuthor = require('~/server/middleware/assistants/validateAuthor');
const { formatMessage, createVisionPrompt } = require('~/app/clients/prompts');
const { encodeAndFormat } = require('~/server/services/Files/images/encode');
const { createRun, StreamRunManager } = require('~/server/services/Runs');
const { addTitle } = require('~/server/services/Endpoints/assistants');
const { createRunBody } = require('~/server/services/createRunBody');
const { sendResponse } = require('~/server/middleware/error');
const setHeaders = require('~/server/middleware/setHeaders');
const {
  releaseBalanceReservation,
  renewBalanceReservation,
  getTransactions,
  reserveBalance,
  getMultiplier,
  getConvo,
  updateAssistantHistoryTip,
  getMessages,
  getProjectFiles,
  getFiles,
  getChatProject,
} = require('~/models');
const { logViolation, getLogStores, distributedLock } = require('~/cache');
const { getOpenAIClient } = require('./helpers');

/**
 * @route POST /
 * @desc Chat with an assistant
 * @access Public
 * @param {object} req - The request object, containing the request data.
 * @param {object} req.body - The request payload.
 * @param {Express.Response} res - The response object, used to send back a response.
 * @returns {void}
 */
const chatV1 = async (req, res) => {
  applyForcedTemporaryRequest(req);
  const appConfig = req.config;

  const {
    text,
    model,
    endpoint,
    files = [],
    promptPrefix,
    assistant_id,
    instructions,
    endpointOption,
    thread_id: _thread_id,
    messageId: _messageId,
    conversationId: convoId,
    parentMessageId: _parentId = Constants.NO_PARENT,
    clientTimestamp,
  } = req.body;
  logger.debug('[/assistants/chat/] request', {
    endpoint,
    conversationId: convoId,
    assistantId: assistant_id,
    hasText: typeof text === 'string' && text.length > 0,
    fileCount: Array.isArray(files) ? files.length : 0,
  });

  /** @type {OpenAI} */
  let openai;
  /** @type {string|undefined} - the current thread id */
  let thread_id = _thread_id;
  /** @type {string|undefined} - the current run id */
  let run_id;
  /** @type {string|undefined} - the parent messageId */
  let parentMessageId = _parentId;
  /** @type {TMessage[]} */
  let previousMessages = [];
  /** @type {import('librechat-data-provider').TConversation | null} */
  let conversation = null;
  /** @type {string[]} */
  let file_ids = [];
  /** @type {Set<string>} */
  let attachedFileIds = new Set();
  /** @type {TMessage | null} */
  let requestMessage = null;
  /** @type {undefined | Promise<ChatCompletion>} */
  let visionPromise;

  const userMessageId = v4();
  const responseMessageId = v4();

  /** @type {string} - The conversation UUID - created if undefined */
  const conversationId = assistantConversationId(req, convoId);

  const cache = getLogStores(CacheKeys.ABORT_KEYS);
  const cacheKey = `${req.user.id}:${conversationId}`;
  /** Registered with the account cleanup barrier by the route, so deletion can stop and drain it. */
  const assistantRun = getAssistantRun(req);

  /** @type {Run | undefined} - The completed run, undefined if incomplete */
  let completedRun;
  let contentRejected = false;
  const claim = createRecoveryClaim({
    cache,
    lock: distributedLock,
    completedRun: () => completedRun,
  });
  const balanceReservations = createBalanceReservations();

  const handleError = assistantRun.guardErrors(res, async (error) => {
    const defaultErrorMessage =
      'The Assistant run failed to initialize. Try sending a message in a new conversation.';
    const messageData = {
      thread_id,
      assistant_id,
      conversationId,
      parentMessageId,
      sender: 'System',
      user: req.user.id,
      shouldSaveMessage: false,
      messageId: responseMessageId,
      endpoint,
    };

    if (error.message === 'Run cancelled') {
      return res.end();
    } else if (error.message === 'Request closed' && completedRun) {
      return;
    } else if (error.message === 'Request closed') {
      logger.debug('[/assistants/chat/] Request aborted on close');
    } else if (/Files.*are invalid/.test(error.message)) {
      const errorMessage = `Files are invalid, or may not have uploaded yet.${
        endpoint === EModelEndpoint.azureAssistants
          ? " If using Azure OpenAI, files are only available in the region of the assistant's model at the time of upload."
          : ''
      }`;
      return sendResponse(req, res, messageData, errorMessage);
    } else if (error?.message?.includes('string too long')) {
      return sendResponse(
        req,
        res,
        messageData,
        'Message too long. The Assistants API has a limit of 32,768 characters per message. Please shorten it and try again.',
      );
    } else if (error?.message?.includes(ViolationTypes.TOKEN_BALANCE)) {
      return sendResponse(req, res, messageData, error.message);
    } else {
      logger.error(`[/assistants/chat/] ${getSafeErrorText(error)}`);
    }

    if (!openai || !thread_id || !run_id) {
      return sendResponse(req, res, messageData, defaultErrorMessage);
    }

    await sleep(2000);

    try {
      if (!(await claim({ key: cacheKey, run_id, error }))) {
        logger.debug('[/assistants/chat/] Run already stopped or recovered');
        return res.end();
      }
      const cancelledRun = await openai.beta.threads.runs.cancel(run_id, { thread_id });
      logger.debug('[/assistants/chat/] Cancelled run:', cancelledRun);
    } catch (error) {
      logger.error('[/assistants/chat/] Error cancelling run', error);
    }

    await sleep(2000);

    let run;
    try {
      run = await openai.beta.threads.runs.retrieve(run_id, { thread_id });
      await recordUsage({
        ...run.usage,
        model: run.model,
        user: req.user.id,
        conversationId,
        transactions: getTransactionsConfig(req.config),
      });
    } catch (error) {
      logger.error('[/assistants/chat/] Error fetching or processing run', error);
    }

    let finalEvent;
    try {
      const runMessages = await checkMessageGaps({
        openai,
        run_id,
        endpoint,
        thread_id,
        conversationId,
        latestMessageId: responseMessageId,
      });

      const errorContentPart = {
        text: {
          value:
            error?.message ?? 'There was an error processing your request. Please try again later.',
        },
        type: ContentTypes.ERROR,
      };

      if (!Array.isArray(runMessages[runMessages.length - 1]?.content)) {
        runMessages[runMessages.length - 1].content = [errorContentPart];
      } else {
        const contentParts = runMessages[runMessages.length - 1].content;
        for (let i = 0; i < contentParts.length; i++) {
          const currentPart = contentParts[i];
          /** @type {CodeToolCall | RetrievalToolCall | FunctionToolCall | undefined} */
          const toolCall = currentPart?.[ContentTypes.TOOL_CALL];
          if (
            toolCall &&
            toolCall?.function &&
            !(toolCall?.function?.output || toolCall?.function?.output?.length)
          ) {
            contentParts[i] = {
              ...currentPart,
              [ContentTypes.TOOL_CALL]: {
                ...toolCall,
                function: {
                  ...toolCall.function,
                  output: 'error processing tool',
                },
              },
            };
          }
        }
        runMessages[runMessages.length - 1].content.push(errorContentPart);
      }

      finalEvent = {
        final: true,
        conversation: await getConvo(req.user.id, conversationId),
        runMessages,
      };
    } catch (error) {
      logger.error('[/assistants/chat/] Error finalizing error process', error);
      return sendResponse(req, res, messageData, 'The Assistant run failed');
    }

    return sendResponse(req, res, finalEvent);
  });

  try {
    res.on(
      'close',
      assistantRun.guard(async () => {
        if (!completedRun && !contentRejected) {
          await handleError(new Error('Request closed'));
        }
      }),
    );
    const projectTurn = await resolveAssistantProjectTurn(
      {
        userId: req.user.id,
        tenantId: req.user.tenantId,
        conversationId: convoId,
        requestedProjectId: endpointOption?.chatProjectId ?? req.body?.chatProjectId,
        resolvedConversation: req.resolvedConversation,
        filters: req.config?.filters,
      },
      { getConvo, getChatProject, getProjectFiles },
    );
    if (projectTurn.rejection) {
      contentRejected = true;
      return res.status(projectTurn.rejection.status).json(projectTurn.rejection.body);
    }
    const existingConversation = projectTurn.conversation;
    const projectInstructions = projectTurn.instructions;
    req.resolvedConversation = existingConversation;
    req.chatProjectContext = projectTurn.context;

    const history = await prepareAssistantHistory(
      {
        user: req.user.id,
        conversationId,
        requestedConversation: convoId,
        parentMessageId,
        thread: _thread_id,
        epoch: existingConversation?.assistantHistoryRevision,
        tip: existingConversation?.assistantHistoryTip,
      },
      updateAssistantHistoryTip,
      () => {
        completedRun = true;
      },
    );
    thread_id = history.thread;

    if (!assistant_id) {
      completedRun = true;
      throw new Error('Missing assistant_id');
    }

    const checkBalanceBeforeRun = async () => {
      const balanceConfig = getBalanceConfig(appConfig);
      if (!balanceConfig?.enabled) {
        return;
      }
      const transactions =
        (await getTransactions({
          user: req.user.id,
          context: 'message',
          conversationId,
        })) ?? [];

      const totalPreviousTokens = Math.abs(
        transactions.reduce((acc, curr) => acc + curr.rawAmount, 0),
      );

      // TODO: make promptBuffer a config option; buffer for title generation.
      const promptBuffer = parentMessageId === Constants.NO_PARENT && !_thread_id ? 200 : 0;
      // 5 is added for labels
      const promptText = joinChatProjectInstructions(
        `${text ?? ''}${promptPrefix ?? ''}`,
        projectInstructions,
      );
      let promptTokens = totalPreviousTokens + (await countTokens(promptText)) + 5 + promptBuffer;
      // Count tokens up to the current context window
      promptTokens = Math.min(promptTokens, getModelMaxTokens(model));

      return await checkBalance(
        {
          req,
          res,
          txData: {
            model,
            user: req.user.id,
            tokenType: 'prompt',
            amount: promptTokens,
          },
        },
        {
          getMultiplier,
          reserveBalance,
          renewBalanceReservation,
          releaseBalanceReservation,
          logViolation,
          balanceConfig,
        },
      );
    };

    const { openai: _openai } = await getOpenAIClient({
      req,
      res,
      endpointOption,
    });

    openai = _openai;
    await validateAuthor({ req, openai });
    let persistedAssistant;
    try {
      persistedAssistant = await preflightAssistantRunContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        config: req.config,
        openai,
        user: req.user,
        assistantId: assistant_id,
        threadId: thread_id,
        getFiles,
      });
    } catch (error) {
      if (!isContentFilterError(error)) {
        throw error;
      }
      contentRejected = true;
      return res.status(error.statusCode).json(error.body);
    }
    if (previousMessages.length) {
      parentMessageId = previousMessages[previousMessages.length - 1].messageId;
    }

    /**
     * Threads rejects an empty message body, so an attachment-only turn sends
     * a minimal note instead. The persisted message keeps its empty text.
     */
    const isAttachmentOnly = !text?.trim() && files.length > 0;
    let userMessage = {
      role: 'user',
      content: isAttachmentOnly ? ATTACHMENT_ONLY_TEXT : text,
      metadata: {
        messageId: userMessageId,
      },
    };

    /** @type {CreateRunBody | undefined} */
    const body = createRunBody({
      assistant_id,
      model,
      promptPrefix,
      instructions,
      endpointOption,
      clientTimestamp,
    });

    const getRequestFileIds = async () => {
      const thread_file_ids = assistantHistoryFiles(existingConversation);

      file_ids = files.map(({ file_id }) => file_id);
      if (file_ids.length || thread_file_ids.length) {
        attachedFileIds = new Set([...file_ids, ...thread_file_ids]);
        if (endpoint === EModelEndpoint.azureAssistants) {
          userMessage.attachments = Array.from(attachedFileIds).map((file_id) => ({
            file_id,
            tools: [{ type: 'file_search' }],
          }));
        } else {
          userMessage.file_ids = Array.from(attachedFileIds);
        }
      }
    };
    if (projectInstructions) {
      body.additional_instructions = joinChatProjectInstructions(
        body.additional_instructions,
        projectInstructions,
      );
    }

    const addVisionPrompt = async () => {
      if (!endpointOption.attachments) {
        return;
      }

      /** @type {MongoFile[]} */
      const attachments = await endpointOption.attachments;
      if (attachments && attachments.every((attachment) => checkOpenAIStorage(attachment.source))) {
        return;
      }

      const assistant = persistedAssistant ?? (await openai.beta.assistants.retrieve(assistant_id));
      const visionToolIndex = assistant.tools.findIndex(
        (tool) => tool?.function && tool?.function?.name === ImageVisionTool.function.name,
      );

      if (visionToolIndex === -1) {
        return;
      }

      let visionMessage = {
        role: 'user',
        content: '',
      };
      const { files, image_urls } = await encodeAndFormat(
        req,
        attachments,
        {
          endpoint: EModelEndpoint.assistants,
        },
        VisionModes.generative,
      );
      visionMessage.image_urls = image_urls.length ? image_urls : undefined;
      if (!visionMessage.image_urls?.length) {
        return;
      }

      const imageCount = visionMessage.image_urls.length;
      const plural = imageCount > 1;
      visionMessage.content = createVisionPrompt(plural);
      visionMessage = formatMessage({ message: visionMessage, endpoint: EModelEndpoint.openAI });

      visionPromise = openai.chat.completions
        .create({
          messages: [visionMessage],
          max_tokens: 4000,
        })
        .catch((error) => {
          logger.error('[/assistants/chat/] Error creating vision prompt', error);
        });

      const pluralized = plural ? 's' : '';
      body.additional_instructions = `${
        body.additional_instructions ? `${body.additional_instructions}\n` : ''
      }The user has uploaded ${imageCount} image${pluralized}.
      Use the \`${ImageVisionTool.function.name}\` tool to retrieve ${
        plural ? '' : 'a '
      }detailed text description${pluralized} for ${plural ? 'each' : 'the'} image${pluralized}.`;

      return files;
    };

    /** @type {Promise<Run>|undefined} */
    let userMessagePromise;
    const inspectFinalMessageFiles = hasActiveFilePolicy(req.config?.filters);

    const initializeThread = async () => {
      /** @type {undefined | MongoFile[]} */
      let processedFiles;
      if (inspectFinalMessageFiles) {
        processedFiles = await addVisionPrompt();
      } else {
        [processedFiles] = await Promise.all([addVisionPrompt(), getRequestFileIds()]);
      }
      const initThreadBody = {
        messages: await assistantThreadMessages(
          userMessage,
          endpoint,
          1,
          {
            reset: history.replay,
            conversationId,
            parentMessageId,
            user: req.user,
          },
          {
            getMessages,
            getFiles,
            config: req.config,
            onTraversalFailure: reportLocatorTraversalFailure,
          },
        ),
        metadata: {
          user: req.user.id,
          conversationId,
        },
      };

      if (processedFiles) {
        for (const file of processedFiles) {
          if (!checkOpenAIStorage(file.source)) {
            attachedFileIds.delete(file.file_id);
            const index = file_ids.indexOf(file.file_id);
            if (index > -1) {
              file_ids.splice(index, 1);
            }
          }
        }

        userMessage.file_ids = file_ids;
      }

      const result = await initializeAssistantHistory(
        initThread,
        {
          openai,
          body: initThreadBody,
          thread_id,
        },
        {
          replay: history.replay,
          closed: () => res.destroyed,
          discard: (id) => openai.beta.threads.delete(id),
        },
      );
      thread_id = result.thread_id;

      createOnTextProgress({
        openai,
        conversationId,
        userMessageId,
        messageId: responseMessageId,
        thread_id,
      });

      requestMessage = {
        user: req.user.id,
        text,
        messageId: userMessageId,
        parentMessageId,
        // TODO: make sure client sends correct format for `files`, use zod
        files,
        file_ids,
        conversationId,
        isCreatedByUser: true,
        assistant_id,
        thread_id,
        model: assistant_id,
        endpoint,
      };

      previousMessages.push(requestMessage);

      /* asynchronous */
      userMessagePromise = assistantRun.track(saveUserMessage(req, { ...requestMessage, model }));

      const conversationProjectId = projectTurn.membershipProjectId;
      conversation = {
        conversationId,
        endpoint,
        promptPrefix: promptPrefix,
        instructions: instructions,
        assistant_id,
        // model,
        ...(conversationProjectId !== undefined ? { chatProjectId: conversationProjectId } : {}),
      };

      if (file_ids.length) {
        conversation.file_ids = file_ids;
      }
    };

    if (inspectFinalMessageFiles) {
      await getRequestFileIds();
      try {
        await preflightAssistantUserMessageContent({
          onTraversalFailure: reportLocatorTraversalFailure,
          config: req.config,
          user: req.user,
          message: userMessage,
          getFiles,
        });
      } catch (error) {
        if (!isContentFilterError(error)) {
          throw error;
        }
        contentRejected = true;
        return res.status(error.statusCode).json(error.body);
      }
    }

    const initialized = await startAssistantHistory(
      history.replay,
      () => assistantRun.track(initializeThread()),
      () => balanceReservations.track(checkBalanceBeforeRun()),
      (status, body) => {
        contentRejected = true;
        res.status(status).json(body);
      },
    );
    if (!initialized) return;

    const sendInitialResponse = () => {
      sendEvent(res, {
        sync: true,
        conversationId,
        // messages: previousMessages,
        requestMessage,
        responseMessage: {
          user: req.user.id,
          messageId: openai.responseMessage.messageId,
          parentMessageId: userMessageId,
          conversationId,
          assistant_id,
          thread_id,
          model: assistant_id,
        },
      });
    };

    /** @type {RunResponse | typeof StreamRunManager | undefined} */
    let response;

    const processRun = async (retry = false) => {
      if (endpoint === EModelEndpoint.azureAssistants) {
        body.model = openai._options.model;
        openai.attachedFileIds = attachedFileIds;
        openai.visionPromise = visionPromise;
        if (retry) {
          response = await runAssistant({
            openai,
            thread_id,
            run_id,
            in_progress: openai.in_progress,
          });
          return;
        }

        /* NOTE:
         * By default, a Run will use the model and tools configuration specified in Assistant object,
         * but you can override most of these when creating the Run for added flexibility:
         */
        const run = await createRun({
          openai,
          thread_id,
          body,
        });

        run_id = run.id;
        assistantRun.cancelOnStop(openai, { thread_id, run_id });
        await cache.set(cacheKey, `${thread_id}:${run_id}`, Time.TEN_MINUTES);
        sendInitialResponse();

        // todo: retry logic
        response = await runAssistant({ openai, thread_id, run_id });
        return;
      }

      /** @type {{[AssistantStreamEvents.ThreadRunCreated]: (event: ThreadRunCreated) => Promise<void>}} */
      const handlers = {
        [AssistantStreamEvents.ThreadRunCreated]: async (event) => {
          await cache.set(cacheKey, `${thread_id}:${event.data.id}`, Time.TEN_MINUTES);
          run_id = event.data.id;
          assistantRun.cancelOnStop(openai, { thread_id, run_id });
          sendInitialResponse();
        },
      };

      const streamRunManager = new StreamRunManager({
        req,
        res,
        openai,
        handlers,
        thread_id,
        visionPromise,
        attachedFileIds,
        responseMessage: openai.responseMessage,
        // streamOptions: {

        // },
      });

      await streamRunManager.runAssistant({
        thread_id,
        body,
      });

      response = streamRunManager;
    };

    try {
      await preflightAssistantRunContent({
        onTraversalFailure: reportLocatorTraversalFailure,
        config: req.config,
        openai,
        user: req.user,
        assistantId: assistant_id,
        threadId: thread_id,
        getFiles,
      });
    } catch (error) {
      if (!isContentFilterError(error)) {
        throw error;
      }
      contentRejected = true;
      return res.status(error.statusCode).json(error.body);
    }
    assistantRun.throwIfStopped();
    setHeaders(req, res, () => {});
    await processRun();
    logger.debug('[/assistants/chat/] response', {
      run: response.run,
      steps: response.steps,
    });

    if (response.run.status === RunStatus.CANCELLED) {
      logger.debug('[/assistants/chat/] Run cancelled, read back by `abortRun`');
      await saveCutOffReply({
        openai,
        run: response,
        thread_id,
        conversationId,
        messageId: responseMessageId,
        parentMessageId: userMessageId,
        userMessage: userMessagePromise,
        assistant_id,
        endpoint,
        spec: endpointOption.spec,
        iconURL: endpointOption.iconURL,
      });
      return res.end();
    }

    if (response.run.status === RunStatus.IN_PROGRESS) {
      balanceReservations.holdUntil(processRun(true));
    }

    completedRun = response.run;

    /** @type {ResponseMessage} */
    const responseMessage = {
      ...(response.responseMessage ?? response.finalMessage),
      parentMessageId: userMessageId,
      conversationId,
      user: req.user.id,
      assistant_id,
      thread_id,
      model: assistant_id,
      endpoint,
      spec: endpointOption.spec,
      iconURL: endpointOption.iconURL,
    };

    if (userMessagePromise) {
      await userMessagePromise;
    }

    const settledConversation = await settleAssistantFinal(() =>
      saveAssistantMessage(req, { ...responseMessage, model }),
    );

    await history.finish(responseMessageId, thread_id);
    sendEvent(res, {
      final: true,
      conversation: { ...conversation, ...settledConversation },
      requestMessage: {
        parentMessageId,
        thread_id,
      },
    });
    res.end();

    if (parentMessageId === Constants.NO_PARENT && !_thread_id) {
      addTitle(req, {
        text,
        responseText: response.text,
        conversationId,
      });
    }

    await addThreadMetadata({
      openai,
      thread_id,
      messageId: responseMessage.messageId,
      messages: response.messages,
    });

    if (!response.run.usage) {
      await sleep(3000);
      completedRun = await openai.beta.threads.runs.retrieve(response.run.id, { thread_id });
      if (completedRun.usage) {
        await recordUsage({
          ...completedRun.usage,
          user: req.user.id,
          model: completedRun.model ?? model,
          conversationId,
          transactions: getTransactionsConfig(req.config),
        });
      }
    } else {
      await recordUsage({
        ...response.run.usage,
        user: req.user.id,
        model: response.run.model ?? model,
        conversationId,
        transactions: getTransactionsConfig(req.config),
      });
    }
  } catch (error) {
    await handleError(error);
  } finally {
    await balanceReservations.release();
  }
};

module.exports = chatV1;
