import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { preview } from 'vite';
import { handleWorkspace } from './workspace.mjs';

/** The stored conversation the gallery draws, shared with the package's own render tests. */
const gallery = JSON.parse(readFileSync(join(import.meta.dirname, 'gallery.json'), 'utf8'));
const galleryApi = '/deployment/gallery/api';

const id = 'fixture-chat';
const generation = { streamId: id, generationCreatedAt: 3000, generationProtocolVersion: 2 };
const api = '/deployment/api';
const base = `${api}/agents/chat`;
let active = false;
let resumed;
let statusRead = false;
let streamed = false;

const parityId = 'fixture-parity';
const parityGeneration = { ...generation, streamId: parityId };
const initial = {
  conversationId: parityId,
  messageId: 'prior',
  parentMessageId: '00000000-0000-0000-0000-000000000000',
  isCreatedByUser: false,
  content: [{ type: 'text', text: 'Stored reply' }],
  files: [
    {
      file_id: 'fixture-document',
      user: 'fixture-owner',
      filename: 'notes.txt',
      type: 'text/plain',
    },
    {
      file_id: 'fixture-image',
      filename: 'chart.png',
      type: 'image/png',
      filepath: '/deployment/images/chart.png',
    },
  ],
};
let parityRows = [initial];
let finishParity;
let earlyAbort = false;
let holdTool = false;
let pause;
let resumeParity;

const send = (res, frame) => res.write(`data: ${JSON.stringify(frame)}\n\n`);
function json(res, code, body) {
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
}
async function body(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return JSON.parse(data);
}

/** A deployment with no theme of its own, holding one finished conversation. */
function handleGallery(req, res, url) {
  if (
    req.headers.authorization !== 'Bearer fixture-token' ||
    req.headers['x-tenant'] !== 'fixture-tenant'
  )
    return json(res, 401, {});
  const path = url.pathname.slice(galleryApi.length);
  if (path === '/config') return json(res, 200, { interface: {} });
  if (path === '/convos') {
    return json(res, 200, {
      conversations: [{ conversationId: gallery.conversationId, title: gallery.title }],
      nextCursor: null,
    });
  }
  if (path === '/agents') {
    return json(res, 200, {
      data: [{ id: 'fixture-agent', name: 'Sales analyst' }],
      has_more: false,
    });
  }
  if (path === `/messages/${gallery.conversationId}`) return json(res, 200, gallery.messages);
  if (path === `/agents/chat/status/${gallery.conversationId}`) {
    return json(res, 200, { active: false });
  }
  return json(res, 404, {});
}

async function handle(req, res, next) {
  const url = new URL(req.url, 'http://localhost');
  if (await handleWorkspace(req, res, url)) return;
  if (req.method === 'GET' && url.pathname.startsWith(`${galleryApi}/`)) {
    return handleGallery(req, res, url);
  }
  if (
    req.method === 'GET' &&
    (url.pathname === `${api}/config` || url.pathname === '/deployment/inline/api/config')
  ) {
    if (
      req.headers.authorization !== 'Bearer fixture-token' ||
      req.headers['x-tenant'] !== 'fixture-tenant'
    )
      return json(res, 401, {});
    const theme =
      url.pathname === `${api}/config`
        ? 'clickhouse'
        : {
            version: 1,
            name: 'inline',
            modes: { light: { colors: { 'rgb-surface-primary': '24 35 46' } } },
          };
    return json(res, 200, { interface: { theme } });
  }
  if (!url.pathname.startsWith(`${api}/`)) return next();
  if (
    req.headers.authorization !== 'Bearer fixture-token' ||
    req.headers['x-tenant'] !== 'fixture-tenant'
  )
    return json(res, 401, {});
  if (req.headers['x-librechat-generation-protocol'] !== '2') return json(res, 400, {});
  if (req.method === 'POST' && req.headers['content-type'] !== 'application/json')
    return json(res, 415, {});
  if (req.method === 'GET' && url.pathname === `${api}/convos`) {
    const cursor = url.searchParams.get('cursor');
    if (cursor && cursor !== 'fixture+next') return json(res, 400, {});
    return json(res, 200, {
      conversations: cursor
        ? [{ conversationId: parityId, title: 'Fixture history' }]
        : [{ conversationId: id, title: 'First conversation' }],
      nextCursor: cursor ? null : 'fixture+next',
    });
  }
  if (
    req.method === 'GET' &&
    url.pathname === `${api}/agents` &&
    url.searchParams.get('requiredPermission') === '1'
  ) {
    return json(res, 200, {
      data: [
        { id: 'fixture-agent', name: 'Fixture agent' },
        { id: 'fixture-second', name: 'Second agent' },
      ],
      has_more: false,
    });
  }
  if (req.method === 'GET' && url.pathname === `${api}/messages/${id}`) {
    return json(res, 200, [{ messageId: 'prior-message', text: 'Prior reply' }]);
  }
  if (
    req.method === 'GET' &&
    url.pathname === `${api}/models` &&
    url.searchParams.get('endpoint') === 'agents'
  ) {
    return json(res, 200, { agents: ['fixture-model'] });
  }
  if (req.method === 'POST' && url.pathname === `${api}/fixture/reset`) {
    parityRows = [initial];
    earlyAbort = false;
    pause = undefined;
    holdTool = false;
    finishParity = undefined;
    resumeParity = undefined;
    return json(res, 200, { success: true });
  }
  if (req.method === 'POST' && url.pathname === `${api}/fixture/finish`) {
    if (!finishParity) return json(res, 409, {});
    finishParity(url.searchParams.has('reconcile'));
    return json(res, 200, { success: true });
  }
  if (req.method === 'POST' && url.pathname === `${base}/resume`) {
    const payload = await body(req);
    if (
      !resumeParity ||
      payload.actionId !== 'fixture-pause' ||
      payload.conversationId !== parityId ||
      payload.agent_id !== 'fixture-second' ||
      payload.generationCreatedAt !== 3000 ||
      (pause === 'ask'
        ? payload.answer !== 'staging'
        : payload.decisions?.length !== 1 ||
          payload.decisions[0].tool_call_id !== 'fixture-lookup' ||
          payload.decisions[0].decision !== 'approve')
    )
      return json(res, 400, {});
    json(res, 200, { status: 'resuming', streamId: parityId, conversationId: parityId });
    resumeParity();
    return;
  }
  if (req.method === 'GET' && url.pathname === `${api}/messages/${parityId}`)
    return json(res, 200, earlyAbort ? [initial] : parityRows);
  if (
    req.method === 'GET' &&
    url.pathname === `${base}/stream/${parityId}` &&
    url.searchParams.get('generationCreatedAt') === '3000' &&
    parityRows.length === 2
  ) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    const prompt = parityRows[1];
    const runId = 'parity-reply';
    if (earlyAbort) {
      send(res, {
        sync: true,
        resumeState: {
          conversationId: parityId,
          responseMessageId: runId,
          sender: 'Fixture agent',
          userMessage: prompt,
          runSteps: [],
          aggregatedContent: [],
        },
      });
      const finish = () => {
        parityRows = [initial];
        earlyAbort = false;
        send(res, {
          final: true,
          terminalStatus: 'aborted',
          aborted: true,
          earlyAbort: true,
          responseMessage: null,
          conversation: { conversationId: parityId },
        });
        res.end();
      };
      finishParity = finish;
      res.once('close', () => {
        if (finishParity === finish) finishParity = undefined;
      });
      return;
    }
    send(res, {
      created: true,
      message: { ...prompt, responseMessageId: runId },
      turn: { responseMessageId: runId },
    });
    send(res, {
      event: 'on_run_step',
      data: {
        id: 'text-step',
        runId,
        index: 0,
        type: 'message_creation',
        stepDetails: { type: 'message_creation', message_creation: { message_id: 'text-step' } },
        usage: null,
      },
    });
    send(res, {
      event: 'on_message_delta',
      data: {
        id: 'text-step',
        delta: { content: [{ type: 'text', text: 'Streaming fixture reply' }] },
      },
    });
    const tool = { id: 'fixture-lookup', name: 'lookup_records', args: '{}', type: 'tool_call' };
    send(res, {
      event: 'on_run_step',
      data: {
        id: 'lookup-step',
        runId,
        index: 1,
        type: 'tool_calls',
        stepDetails: { type: 'tool_calls', tool_calls: [tool] },
        usage: null,
      },
    });
    if (holdTool) {
      send(res, {
        event: 'attachment',
        data: {
          type: 'file',
          filename: 'live.csv',
          filepath: `/deployment/api/files/code/download/${'s'.repeat(21)}/${'f'.repeat(21)}?execution_profile=stateful`,
          toolCallId: tool.id,
          messageId: runId,
          conversationId: parityId,
        },
      });
      send(res, {
        event: 'on_message_delta',
        data: {
          id: 'text-step',
          delta: {
            content: [
              { type: 'text', text: '\n\n[Download live CSV](sandbox:/mnt/data/live.csv)' },
            ],
          },
        },
      });
    }
    if (!holdTool) {
      send(res, {
        event: 'on_run_step_completed',
        data: {
          result: {
            id: 'lookup-step',
            index: 1,
            tool_call: { ...tool, output: 'Records found' },
          },
        },
      });
    }
    const finish = (reconcile) => {
      const reply = {
        conversationId: parityId,
        messageId: 'parity-reply',
        parentMessageId: 'parity-prompt',
        isCreatedByUser: false,
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'fixture-lookup',
              name: 'lookup_records',
              args: '{}',
              output: 'Records found',
              runStepStatus: 'completed',
            },
          },
          { type: 'text', phase: 'commentary', text: 'Summary follows' },
          {
            type: 'tool_call',
            tool_call: {
              id: 'fixture-card',
              name: 'fixture_summary',
              args: '{}',
              output: 'Custom summary',
              runStepStatus: 'completed',
            },
          },
          { type: 'text', text: 'Reloaded final reply' },
        ],
        attachments: [
          {
            type: 'file',
            filename: 'fallback.csv',
            filepath: `/deployment/api/files/code/download/${'s'.repeat(21)}/${'g'.repeat(21)}?execution_profile=stateful`,
            toolCallId: 'fixture-card',
            messageId: 'parity-reply',
            conversationId: parityId,
          },
          {
            type: 'file',
            file_id: 'fixture-csv',
            user: 'fixture-owner',
            filename: 'result.csv',
            filepath: '/files/result.csv',
            source: 'local',
            toolCallId: 'fixture-card',
            messageId: 'parity-reply',
            conversationId: parityId,
          },
          {
            type: 'ui_resources',
            toolCallId: 'fixture-card',
            messageId: 'parity-reply',
            conversationId: parityId,
            ui_resources: [
              {
                resourceId: 'fixture-resource',
                uri: 'ui://fixture/summary',
                mimeType: 'text/html;profile=mcp-app',
                toolName: 'fixture_summary',
                serverName: 'fixture',
                name: 'Summary resource',
              },
            ],
          },
        ],
      };
      parityRows.push(reply);
      if (reconcile) {
        send(res, {
          final: true,
          terminalStatus: 'complete',
          reconcile: true,
          reconcileReason: 'terminal_payload_missing',
          conversation: { conversationId: parityId },
        });
        res.end();
        return;
      }
      send(res, {
        final: true,
        terminalStatus: 'complete',
        requestMessage: prompt,
        responseMessage: reply,
        conversation: { conversationId: parityId },
      });
      res.end();
    };
    if (pause) {
      const payload =
        pause === 'ask'
          ? {
              type: 'ask_user_question',
              tool_call_id: 'fixture-ask',
              question: {
                question: 'Which environment?',
                options: [{ label: 'Staging', value: 'staging' }],
              },
            }
          : {
              type: 'tool_approval',
              action_requests: [{ name: tool.name, tool_call_id: tool.id, arguments: {} }],
              review_configs: [
                {
                  action_name: tool.name,
                  tool_call_id: tool.id,
                  allowed_decisions: ['approve', 'reject'],
                },
              ],
            };
      send(res, {
        event: 'on_pending_action',
        data: {
          actionId: 'fixture-pause',
          streamId: parityId,
          conversationId: parityId,
          responseMessageId: runId,
          createdAt: Date.now(),
          payload,
        },
      });
      resumeParity = () => finish(false);
      res.once('close', () => {
        resumeParity = undefined;
      });
    }
    finishParity = finish;
    res.once('close', () => {
      if (finishParity === finish) finishParity = undefined;
    });
    return;
  }
  if (req.method === 'POST' && url.pathname === `${base}/agents`) {
    const payload = await body(req);
    if (payload.conversationId === parityId) {
      if (
        payload.agent_id !== 'fixture-second' ||
        payload.text !== 'Send parity' ||
        payload.parentMessageId !== initial.messageId ||
        payload.fixtureContext !== 'external'
      )
        return json(res, 400, {});
      earlyAbort = payload.fixtureEarlyAbort === true;
      holdTool = payload.fixtureHoldTool === true;
      pause = payload.fixturePause;
      parityRows = [
        initial,
        {
          conversationId: parityId,
          messageId: 'parity-prompt',
          parentMessageId: payload.parentMessageId,
          isCreatedByUser: true,
          text: payload.text,
          content: [{ type: 'text', text: payload.text }],
        },
      ];
      return json(res, 200, { ...parityGeneration, conversationId: parityId });
    }
    if (payload.text !== 'Hello' || payload.conversationId !== id || 'context' in payload) {
      return json(res, 400, {});
    }
    active = true;
    statusRead = false;
    streamed = false;
    resumed = undefined;
    return json(res, 200, { ...generation, conversationId: id });
  }
  if (req.method === 'GET' && url.pathname === `${base}/status/${parityId}`) {
    return json(res, 200, {
      ...parityGeneration,
      active: parityRows.length === 2,
      createdAt: parityGeneration.generationCreatedAt,
    });
  }
  if (req.method === 'GET' && url.pathname === `${base}/status/${id}`) {
    statusRead = streamed;
    return json(res, 200, { ...generation, active, createdAt: generation.generationCreatedAt });
  }
  if (req.method === 'POST' && url.pathname === `${base}/abort`) {
    const payload = await body(req);
    if (!resumed || !active || payload.streamId !== id || payload.generationCreatedAt !== 3000) {
      return json(res, 400, {});
    }
    active = false;
    send(resumed, {
      final: true,
      terminalStatus: 'aborted',
      responseMessage: {
        messageId: 'fixture-reply',
        conversationId: id,
        isCreatedByUser: false,
        content: [
          {
            type: 'tool_call',
            tool_call: {
              id: 'lookup-1',
              name: 'lookup_records',
              args: '{}',
              output: 'Found 3 records',
              runStepStatus: 'completed',
            },
          },
          { type: 'text', text: '**Backend reply**' },
        ],
      },
    });
    resumed.end();
    return json(res, 200, { success: true });
  }
  if (
    req.method !== 'GET' ||
    url.pathname !== `${base}/stream/${id}` ||
    !active ||
    url.searchParams.get('generationCreatedAt') !== '3000'
  ) {
    return json(res, 400, {});
  }
  const replay = url.searchParams.get('resume') === 'true';
  if (replay && !statusRead) return json(res, 409, {});
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  if (replay) {
    resumed = res;
    return send(res, { sync: true, conversationId: id });
  }
  streamed = true;
  return send(res, { message: true, text: 'Hello' });
}

await preview({
  configFile: false,
  preview: { host: '127.0.0.1', port: 4178, strictPort: true },
  plugins: [
    {
      name: 'fixture-generation',
      configurePreviewServer(server) {
        server.middlewares.use((req, res, next) => {
          void handle(req, res, next).catch(next);
        });
      },
    },
  ],
});
