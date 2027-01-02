import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createMethods, createModels } from '@librechat/data-schemas';
import { AgentCapabilities, Constants, EModelEndpoint, Tools } from 'librechat-data-provider';
import type { TCustomConfig, TModelSpec } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { ThreadMessage } from '~/utils/message';
import type { TurnScope } from '~/agents/scope';
import { createFileSearch, usesFullContext, withOfferedSearch } from './search';
import { config, makeAgent, user as person } from './__tests__/helpers/agents';
import { readBranchFiles, updateChatTurnState } from './state';

const user = { ...person, id: new mongoose.Types.ObjectId().toString() };
const NO_PARENT = String(Constants.NO_PARENT);
const conversationId = 'conversation-1';
const rag = { url: 'http://rag.test' };
const spec = (fields: Partial<TModelSpec> = {}): TModelSpec => ({
  name: 'spec',
  label: 'Spec',
  preset: { endpoint: EModelEndpoint.openAI },
  ...fields,
});

let mongo: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  mongo = await MongoMemoryServer.create();
  createModels(mongoose);
  methods = createMethods(mongoose);
  await mongoose.connect(mongo.getUri());
  const file = (file_id: string, fields: object = {}) => ({
    file_id,
    user: user.id,
    filename: `${file_id}.pdf`,
    filepath: `/uploads/${file_id}.pdf`,
    type: 'application/pdf',
    bytes: 1,
    object: 'file',
    source: 'local',
    context: 'message_attachment',
    ...fields,
  });
  await mongoose.models.File.create([
    file('indexed', { embedded: true }),
    file('cleared', { embedded: false, metadata: { searchDestination: true } }),
    file('plain', { embedded: false }),
    file('foreign', { embedded: true, user: new mongoose.Types.ObjectId() }),
  ]);
  const message = (messageId: string, parentMessageId: string, file_id?: string) => ({
    messageId,
    parentMessageId,
    conversationId,
    user: user.id,
    isCreatedByUser: true,
    files: file_id ? [{ file_id }] : undefined,
  });
  await mongoose.models.Message.create([
    message('first', NO_PARENT, 'indexed'),
    message('reply', 'first'),
    message('sibling', NO_PARENT, 'plain'),
    message('sibling-reply', 'sibling'),
  ]);
});

afterAll(async () => {
  await mongoose.disconnect();
  await mongo.stop();
});

interface Case {
  toggle?: boolean;
  modelSpec?: TModelSpec;
  endpoint?: string;
  compares?: boolean;
  available?: boolean;
  fullContext?: string;
  url?: string;
  parent?: string;
  sent?: string[];
  excluded?: string[];
  projectFiles?: object[];
  capabilities?: AgentCapabilities[];
  outputProtection?: TCustomConfig['outputProtection'];
  /** The ids an earlier step of the turn read off the branch. */
  known?: string[];
}

/** Runs the rule as agent setup does, on an agent loaded with the tool if it was asked for. */
async function decide({
  toggle,
  modelSpec,
  compares = false,
  available = true,
  fullContext,
  url = rag.url,
  parent = 'reply',
  known,
  outputProtection,
  sent = [],
  excluded,
  projectFiles,
  endpoint = EModelEndpoint.openAI,
  capabilities = [AgentCapabilities.file_search],
}: Case) {
  const appConfig: AppConfig = {
    ...config,
    config: { ...config.config, outputProtection },
    endpoints: { agents: { capabilities } },
  };
  const scope: TurnScope = { user, config: appConfig, body: {} };
  if (known) {
    const branchFiles = { conversationId, parentMessageId: parent, ids: known };
    updateChatTurnState(scope, { branchFiles });
  }
  const getMessages = jest.fn((filter: object, select: string) =>
    mongoose.models.Message.find(filter).select(select).lean<ThreadMessage[]>(),
  );
  const getFiles = jest.fn(methods.getFiles);
  const search = createFileSearch({
    scope,
    toggle,
    endpoint,
    compares,
    rag: { url, fullContext },
    modelSpec: modelSpec ?? null,
    resolveGrants: async () => ({ fileSearch: available }),
  });
  const found = await search.find(
    {
      conversationId,
      parentMessageId: parent,
      requestFiles: sent.map((file_id) => ({ file_id })),
      conversation: Promise.resolve({ excludedFiles: excluded }),
      project: Promise.resolve(projectFiles ? { files: projectFiles } : undefined),
    },
    { getFiles, getMessages },
  );
  const agent = makeAgent('ephemeral');
  agent.tools = toggle === true ? [Tools.file_search] : [];
  search.settle(agent, found, available);
  return {
    scope,
    tools: agent.tools,
    whole: usesFullContext(scope),
    reads: getMessages,
    files: getFiles,
    branch: readBranchFiles(scope, conversationId, parent),
  };
}

const tool = [Tools.file_search];

describe('createFileSearch', () => {
  it.each<[string, Case, string[]]>([
    ['not chosen, a file of an earlier message', {}, tool],
    ['not chosen, a file sent now', { parent: NO_PARENT, sent: ['indexed'] }, tool],
    ['not chosen, a file to index again', { parent: NO_PARENT, sent: ['cleared'] }, tool],
    ['not chosen, a project with files', { parent: 'sibling-reply', projectFiles: [{}] }, tool],
    ['not chosen, a spec that says nothing', { modelSpec: spec() }, tool],
    ['switched on', { toggle: true, parent: NO_PARENT }, tool],
    ['not chosen, a file only in another branch', { parent: 'sibling-reply' }, []],
    ['not chosen, an attachment not kept for search', { parent: 'none', sent: ['plain'] }, []],
    ['not chosen, a file of somebody else', { parent: 'none', sent: ['foreign'] }, []],
    ['not chosen, the file left out of the chat', { excluded: ['indexed'] }, []],
    ['not chosen, no permission', { available: false }, []],
    ['switched off', { toggle: false, sent: ['indexed'] }, []],
    ['switched off by the spec', { modelSpec: spec({ fileSearch: false }) }, []],
    [
      'switched off by a spec without controls',
      { toggle: undefined, modelSpec: spec({ fileSearch: false, hideBadgeRow: true }) },
      [],
    ],
    ['a saved agent', { endpoint: EModelEndpoint.agents }, []],
  ])('%s', async (_label, input, expected) => {
    const { tools, whole } = await decide(input);
    expect(tools).toEqual(expected);
    expect(whole).toBe(false);
  });

  it.each<[string, Case]>([
    ['the person chose', { toggle: true }],
    ['the spec chose', { modelSpec: spec({ fileSearch: true }) }],
    ['the capability is off', { capabilities: [] }],
    ['answers are checked as plain text', { outputProtection: { version: 1 } }],
    ['no RAG API is set up', { url: '' }],
    ['a saved agent answers', { endpoint: EModelEndpoint.agents }],
    ['the chat begins', { parent: NO_PARENT }],
  ])('reads no messages when %s', async (_label, input) => {
    const { reads, tools } = await decide(input);
    expect(reads).not.toHaveBeenCalled();
    if (input.toggle == null && input.modelSpec == null) expect(tools).toEqual([]);
  });

  it.each<[string, Case]>([
    ['a file of an earlier message', {}],
    ['the files of the branch known already', { known: ['indexed'] }],
    ['a file sent now', { parent: NO_PARENT, sent: ['indexed'] }],
    ['a second model', { toggle: false, compares: true }],
  ])('reads nothing for a role that may not search: %s', async (_label, input) => {
    const { reads, files, tools } = await decide({ ...input, available: false });
    expect(reads).not.toHaveBeenCalled();
    expect(files).not.toHaveBeenCalled();
    expect(tools).toEqual([]);
  });

  it.each([
    ['not read yet', undefined, 1],
    ['known from an earlier step', ['indexed'], 0],
  ])('keeps the files of the branch for the rest of the turn: %s', async (_label, known, times) => {
    const { tools, reads, branch } = await decide({ known });
    expect(tools).toEqual(tool);
    expect(reads).toHaveBeenCalledTimes(times);
    expect(branch?.ids).toEqual(['indexed']);
    expect(branch?.records).toEqual([expect.objectContaining({ file_id: 'indexed' })]);
  });

  it('offers the tool to a second model whose spec says nothing, not to one that is off', async () => {
    const { scope } = await decide({ modelSpec: spec({ fileSearch: false }), compares: true });
    expect(withOfferedSearch(scope, [])).toEqual(tool);
    expect(withOfferedSearch(scope, [], false)).toEqual([]);
  });

  it.each<[string, Case, boolean, string[]]>([
    ['not chosen', {}, true, []],
    ['switched on', { toggle: true }, true, tool],
    ['switched off', { toggle: false }, false, []],
    ['switched off by the spec', { modelSpec: spec({ fileSearch: false }) }, false, []],
    ['no permission', { available: false }, false, []],
    ['a saved agent', { endpoint: EModelEndpoint.agents }, false, []],
  ])('puts whole files in the prompt or not: %s', async (_label, input, expected, tools) => {
    const result = await decide({ ...input, fullContext: 'true' });
    expect(result.whole).toBe(expected);
    expect(result.tools).toEqual(tools);
  });
});
