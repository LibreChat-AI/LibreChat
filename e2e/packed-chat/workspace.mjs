/** A small LibreChat deployment with saved agents, a model spec on a custom endpoint, and chats
 *  that are stored as they are started. A started reply is held until the test finishes it. */
const api = '/deployment/embed/api';
const root = '00000000-0000-0000-0000-000000000000';
const agents = [
  { id: 'agent_analyst', name: 'Sales analyst', description: 'Knows the sales figures' },
];
const specs = [{ name: 'general', label: 'General help' }];

const row = (conversationId, messageId, parentMessageId, fields) => ({
  conversationId,
  messageId,
  parentMessageId,
  isCreatedByUser: false,
  ...fields,
});
const saved = (conversationId, title, agent) => [
  conversationId,
  {
    conversation: { conversationId, title, endpoint: 'agents', agent_id: agent.id },
    messages: [
      row(conversationId, `${conversationId}-1`, root, {
        isCreatedByUser: true,
        text: `Question about ${title}`,
      }),
      row(conversationId, `${conversationId}-2`, `${conversationId}-1`, {
        text: `Stored answer about ${title}`,
        endpoint: 'agents',
        model: agent.id,
        sender: agent.name,
      }),
    ],
  },
];

/** Five turns under the older of two first answers, too long together for the column. */
function branched() {
  const id = 'embed-branches';
  const ask = (name, parent) =>
    row(id, name, parent, { isCreatedByUser: true, text: `Question ${name}` });
  const answer = (name, parent) =>
    row(id, name, parent, {
      text: `Answer ${name}. ${'The figures for the quarter by region. '.repeat(24)}`,
      endpoint: 'agents',
      model: agents[0].id,
      sender: agents[0].name,
    });
  const messages = [ask('q1', root), answer('a1', 'q1'), answer('b1', 'q1')];
  for (const turn of [2, 3, 4, 5]) {
    messages.push(ask(`q${turn}`, `a${turn - 1}`), answer(`a${turn}`, `q${turn}`));
  }
  const conversation = { title: 'Branches', endpoint: 'agents', agent_id: agents[0].id };
  return [id, { conversation: { conversationId: id, ...conversation }, messages }];
}

let chats;
let turns;
let count;
/** What the server keeps of the last turn in each chat once it is over. */
let outcomes = new Map();

function reset() {
  count = 0;
  turns = new Map();
  outcomes = new Map();
  chats = new Map([
    saved('embed-analysis', 'Quarterly analysis', agents[0]),
    saved('embed-retired', 'Old notes', { id: 'agent_retired', name: 'Retired helper' }),
    saved('embed-archived', 'Archived report', agents[0]),
  ]);
}
reset();

const json = (res, code, body) =>
  res.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
async function read(req) {
  let data = '';
  for await (const chunk of req) data += chunk;
  return data ? JSON.parse(data) : {};
}
const send = (res, frame) => res.write(`data: ${JSON.stringify(frame)}\n\n`);

/** Starts a turn the way the server stores one: the prompt at once, the reply when it is done. */
function start(endpoint, payload) {
  const turn = ++count;
  const conversationId = payload.conversationId ?? `embed-new-${turn}`;
  const chat = chats.get(conversationId) ?? {
    conversation: { conversationId, title: 'New Chat' },
    messages: [],
  };
  const label = specs.find(({ name }) => name === payload.spec)?.label;
  const agent = agents.find(({ id }) => id === payload.agent_id);
  /** A rerun answers a stored prompt again. Any other turn stores its own, under the id the client
   *  asked for, if it did. */
  const replayed =
    payload.isRegenerate &&
    chat.messages.find(({ messageId }) => messageId === payload.overrideParentMessageId);
  const promptId = payload.overrideUserMessageId?.split('__')[0] ?? `prompt-${turn}`;
  const prompt =
    replayed ||
    row(conversationId, promptId, payload.parentMessageId, {
      isCreatedByUser: true,
      text: payload.text,
    });
  const model = agent?.id ?? payload.model;
  const reply = row(conversationId, `reply-${turn}`, prompt.messageId, {
    text: `Answer ${turn} from ${agent?.name ?? `${endpoint} ${payload.model}`}`,
    endpoint,
    model,
    sender: agent?.name ?? label,
  });
  chat.conversation = {
    ...chat.conversation,
    endpoint,
    endpointType: payload.endpointType,
    model: payload.model,
    spec: payload.spec,
    agent_id: agent?.id ?? `${endpoint}__${payload.model}`,
  };
  if (!replayed) chat.messages.push(prompt);
  chats.set(conversationId, chat);
  const shape = {
    responseMessageId: reply.messageId,
    ...(replayed && { isRegenerate: true }),
    ...(payload.isContinued && { isContinued: true, sourceMessageId: payload.responseMessageId }),
  };
  const running = { prompt, reply, shape, createdAt: 5000 + turn, readers: new Set() };
  turns.set(conversationId, running);
  return {
    streamId: conversationId,
    conversationId,
    generationCreatedAt: running.createdAt,
    generationProtocolVersion: 2,
    status: 'started',
  };
}

function follow(res, id) {
  const running = turns.get(id);
  if (!running) return json(res, 404, {});
  const { prompt, reply, shape, readers } = running;
  const runId = reply.messageId;
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
  send(res, {
    created: true,
    message: { ...prompt, responseMessageId: runId },
    turn: shape,
  });
  send(res, {
    event: 'on_run_step',
    data: {
      id: `step-${runId}`,
      runId,
      index: 0,
      type: 'message_creation',
      stepDetails: { type: 'message_creation', message_creation: { message_id: runId } },
      usage: null,
    },
  });
  send(res, {
    event: 'on_message_delta',
    data: { id: `step-${runId}`, delta: { content: [{ type: 'text', text: reply.text }] } },
  });
  readers.add(res);
  res.once('close', () => readers.delete(res));
}

function finish() {
  for (const [id, { prompt, reply, readers, createdAt }] of turns) {
    outcomes.set(id, {
      createdAt,
      status: 'complete',
      userMessageId: prompt.messageId,
      responseMessageId: reply.messageId,
    });
    const chat = chats.get(id);
    chat.messages.push(reply);
    for (const res of readers) {
      send(res, {
        final: true,
        terminalStatus: 'complete',
        requestMessage: prompt,
        responseMessage: reply,
        conversation: { conversationId: id },
      });
      res.end();
    }
    if (chat.conversation.title === 'New Chat') chat.conversation.title = `About ${prompt.text}`;
  }
  turns.clear();
}

/** Answers one request of the embedded deployment; `false` when it is not one. */
export async function handleWorkspace(req, res, url) {
  if (!url.pathname.startsWith(`${api}/`)) return false;
  if (
    req.headers.authorization !== 'Bearer fixture-token' ||
    req.headers['x-tenant'] !== 'fixture-tenant'
  ) {
    json(res, 401, {});
    return true;
  }
  const [area, ...rest] = url.pathname
    .slice(api.length + 1)
    .split('/')
    .map(decodeURIComponent);
  const id = rest.at(-1);
  if (req.method === 'POST') {
    const payload = await read(req);
    if (area === 'fixture') {
      if (id === 'reset') reset();
      else if (id === 'branch') chats.set(...branched());
      else finish();
      json(res, 200, {});
    } else if (area === 'convos' && id === 'fork') {
      const source = chats.get(payload.conversationId);
      const conversation = {
        ...source.conversation,
        conversationId: `${payload.conversationId}-fork`,
        title: `${source.conversation.title}, forked`,
      };
      const messages = source.messages.map((message) => ({
        ...message,
        conversationId: conversation.conversationId,
      }));
      chats.set(conversation.conversationId, { conversation, messages });
      json(res, 200, { conversation, messages });
    } else if (area === 'agents' && id === 'abort') {
      if (turns.has(payload.conversationId)) finish();
      json(res, 200, { success: true, aborted: payload.conversationId });
    } else if (area === 'agents' && rest[0] === 'chat') {
      const agent = payload.endpoint === 'agents';
      const usable = agent
        ? agents.some(({ id }) => id === payload.agent_id)
        : payload.endpointType === 'custom' && specs.some(({ name }) => name === payload.spec);
      if (usable && id === payload.endpoint) json(res, 200, start(id, payload));
      else json(res, 404, { type: 'agent_not_found' });
    } else json(res, 404, {});
    return true;
  }
  if (area === 'config') json(res, 200, { interface: {}, modelSpecs: { list: specs } });
  else if (area === 'convos' && !id) {
    const conversations = [...chats.values()].map(({ conversation }) => conversation);
    json(res, 200, { conversations: conversations.reverse(), nextCursor: null });
  } else if (area === 'convos') {
    const chat = chats.get(id);
    json(res, chat ? 200 : 404, chat?.conversation ?? null);
  } else if (area === 'messages') {
    const chat = chats.get(id);
    json(res, chat ? 200 : 404, chat?.messages ?? {});
  } else if (area === 'agents' && !id) json(res, 200, { data: agents, has_more: false });
  else if (area === 'agents' && rest[0] === 'chat') {
    if (rest[1] === 'stream') follow(res, id);
    else {
      const running = turns.get(id);
      json(res, 200, {
        active: running != null,
        terminalOutcome: outcomes.get(id),
        ...(running && {
          streamId: id,
          createdAt: running.createdAt,
          generationCreatedAt: running.createdAt,
          generationProtocolVersion: 2,
        }),
      });
    }
  } else if (area === 'agents') {
    const agent = agents.find((agent) => agent.id === id);
    json(res, agent ? 200 : 404, agent ?? {});
  } else json(res, 404, {});
  return true;
}
