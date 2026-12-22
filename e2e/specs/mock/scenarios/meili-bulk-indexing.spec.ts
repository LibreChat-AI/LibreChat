import path from 'path';
import http from 'node:http';
import { MongoClient } from 'mongodb';
import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { expect, test } from '@playwright/test';
import type { AddressInfo } from 'node:net';
import type { Db } from 'mongodb';
import { getMongoUri } from '../../../setup/env';

/**
 * Exercises real duplicate, fork, import, and startup indexSync against real MongoDB
 * and a loopback Meilisearch HTTP fixture that records SDK writes and deletes.
 */

const REPO_ROOT = path.resolve(__dirname, '../../../..');
const DRIVER = path.join(__dirname, 'meili-bulk-write.cjs');
const NO_AUTO_INDEX = path.join(__dirname, 'no-auto-index.cjs');

type SearchDocument = Record<string, unknown>;

interface SearchIndex {
  primaryKey: string;
  documents: Map<string, SearchDocument>;
}

interface FakeSearch {
  url: string;
  indexes: Map<string, SearchIndex>;
  setUnavailable: (value: boolean) => void;
  close: () => Promise<void>;
}

async function readBody(request: http.IncomingMessage): Promise<unknown> {
  let raw = '';
  for await (const chunk of request) {
    raw += chunk;
  }
  return raw ? JSON.parse(raw) : undefined;
}

async function startFakeSearch(seed: Record<string, SearchIndex>): Promise<FakeSearch> {
  const indexes = new Map(Object.entries(seed));
  let unavailable = false;
  let taskUid = 0;

  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://search');
    const parts = url.pathname.split('/').filter(Boolean);
    const body = await readBody(request);
    const send = (status: number, payload: unknown) => {
      response.writeHead(status, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify(payload));
    };

    if (unavailable) {
      return send(503, { code: 'service_unavailable', message: 'Meilisearch unavailable' });
    }

    const task = (indexUid?: string) =>
      send(202, {
        taskUid: ++taskUid,
        indexUid,
        status: 'enqueued',
        type: 'documentAdditionOrUpdate',
        enqueuedAt: new Date().toISOString(),
      });

    if (parts[0] === 'health') {
      return send(200, { status: 'available' });
    }
    if (parts[0] === 'tasks') {
      return send(200, {
        uid: Number(parts[1]),
        status: 'succeeded',
        type: 'documentAdditionOrUpdate',
      });
    }
    if (parts[0] !== 'indexes') {
      return send(404, { code: 'not_found', message: url.pathname });
    }
    if (parts.length === 1 && request.method === 'POST') {
      const { uid, primaryKey } = body as { uid: string; primaryKey: string };
      indexes.set(uid, indexes.get(uid) ?? { primaryKey, documents: new Map() });
      return task(uid);
    }

    const uid = parts[1];
    const index = indexes.get(uid);
    if (!index) {
      return send(404, {
        code: 'index_not_found',
        type: 'invalid_request',
        message: `Index \`${uid}\` not found.`,
      });
    }
    const resource = parts.slice(2).join('/');

    if (resource === '' && request.method === 'GET') {
      return send(200, { uid, primaryKey: index.primaryKey });
    }
    if (resource === 'settings') {
      return request.method === 'GET' ? send(200, { filterableAttributes: ['user'] }) : task(uid);
    }
    if (resource === 'documents/fetch' || (resource === 'documents' && request.method === 'GET')) {
      const query =
        resource === 'documents/fetch'
          ? (body as { filter?: string; limit?: number; offset?: number })
          : {
              limit: Number(url.searchParams.get('limit') ?? 20),
              offset: Number(url.searchParams.get('offset') ?? 0),
            };
      const all = [...index.documents.values()];
      const matching = query.filter
        ? all.filter((doc) => doc.user == null || doc.user === '')
        : all;
      const offset = query.offset ?? 0;
      const limit = query.limit ?? 20;
      return send(200, {
        results: matching.slice(offset, offset + limit),
        offset,
        limit,
        total: matching.length,
      });
    }
    if (resource === 'documents' && (request.method === 'POST' || request.method === 'PUT')) {
      const documents = body as SearchDocument[];
      for (const document of documents) {
        const id = String(document[index.primaryKey]);
        const merged =
          request.method === 'PUT' ? { ...index.documents.get(id), ...document } : document;
        index.documents.set(id, merged);
      }
      return task(uid);
    }
    if (resource === 'documents/delete-batch') {
      for (const id of body as string[]) {
        index.documents.delete(String(id));
      }
      return task(uid);
    }
    if (parts[2] === 'documents' && parts[3] && request.method === 'DELETE') {
      index.documents.delete(decodeURIComponent(parts[3]));
      return task(uid);
    }
    return send(404, { code: 'not_found', message: `${request.method} ${url.pathname}` });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    indexes,
    setUnavailable: (value: boolean) => {
      unavailable = value;
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

function searchIndex(primaryKey: string, documents: SearchDocument[] = []): SearchIndex {
  return {
    primaryKey,
    documents: new Map(documents.map((doc) => [String(doc[primaryKey]), doc])),
  };
}

function scenarioMongoUri(): string {
  const uri = new URL(getMongoUri());
  uri.pathname = `/meili-bulk-${randomUUID().slice(0, 8)}`;
  return uri.toString();
}

async function withScenarioDb<T>(uri: string, run: (db: Db) => Promise<T>): Promise<T> {
  const client = new MongoClient(uri);
  await client.connect();
  try {
    return await run(client.db());
  } finally {
    await client.close();
  }
}

function runDriver(
  mongoUri: string,
  searchUrl: string,
  mode: string,
  payload: Record<string, unknown> = {},
): Promise<string> {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    MONGO_URI: mongoUri,
    MEILI_HOST: searchUrl,
    MEILI_MASTER_KEY: 'scenario-master-key',
    SEARCH: 'true',
    USE_REDIS: 'false',
    MEILI_SYNC_THRESHOLD: '1000',
    MEILI_SYNC_DELAY_MS: '1',
    NODE_OPTIONS: process.env.NODE_OPTIONS
      ? `${process.env.NODE_OPTIONS} --require ${NO_AUTO_INDEX}`
      : `--require ${NO_AUTO_INDEX}`,
  };
  delete env.MEILI_NO_SYNC;

  const child = spawn(process.execPath, [DRIVER, mode], {
    cwd: REPO_ROOT,
    env,
  });
  let stdout = '';
  let stderr = '';
  child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve, reject) => {
    child.on('error', reject);
    child.stdin.on('error', reject);
    child.on('close', (code) =>
      code === 0
        ? resolve(stdout)
        : reject(new Error(`driver (${mode}) exited ${code}:\n${stdout}\n${stderr}`)),
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

function parseDriverResult<T>(stdout: string): T {
  const line = stdout
    .split('\n')
    .reverse()
    .find((entry) => entry.startsWith('SCENARIO_RESULT:'));
  if (!line) {
    throw new Error(`Missing SCENARIO_RESULT in driver output:\n${stdout}`);
  }
  return JSON.parse(line.slice('SCENARIO_RESULT:'.length)) as T;
}

test('duplicated, forked, and imported chats are indexed immediately without restart @scenario:duplicated-forked-and-imported-chats-indexed-immediately', async () => {
  test.setTimeout(120_000);
  const mongoUri = scenarioMongoUri();
  const userId = randomBytes(12).toString('hex');
  const originalConversationId = randomUUID();
  const userMessageId = randomUUID();
  const replyMessageId = randomUUID();
  const search = await startFakeSearch({
    messages: searchIndex('messageId'),
    convos: searchIndex('conversationId'),
  });

  try {
    const raw = await runDriver(mongoUri, search.url, 'duplicate-fork-import', {
      userId,
      originalConversationId,
      userMessageId,
      replyMessageId,
    });
    const output = parseDriverResult<{
      duplicatedConversationId: string;
      forkedConversationId: string;
      importedConversationId: string;
      expectedConversationIds: string[];
      expectedMessageIds: string[];
    }>(raw);

    const indexedConvos = search.indexes.get('convos')!.documents;
    const indexedMessages = search.indexes.get('messages')!.documents;

    // Original chat was deleted, while duplicated, forked, and imported chats are indexed.
    expect(indexedConvos.has(originalConversationId)).toBe(false);
    expect(indexedMessages.has(userMessageId)).toBe(false);
    expect(indexedMessages.has(replyMessageId)).toBe(false);

    for (const convoId of output.expectedConversationIds) {
      expect(indexedConvos.get(convoId)).toMatchObject({ conversationId: convoId, user: userId });
    }

    const texts = output.expectedMessageIds.map((id) =>
      String(indexedMessages.get(id)?.text ?? ''),
    );
    expect(texts).toEqual(
      expect.arrayContaining([
        'Notes about the zebrafish tank',
        'Keep zebrafish water at 26C',
        'Imported axolotl habitat guide',
        'Axolotls prefer cool water',
      ]),
    );
    expect(texts.filter((text) => text === 'Notes about the zebrafish tank')).toHaveLength(2);
    expect(texts.filter((text) => text === 'Keep zebrafish water at 26C')).toHaveLength(2);
  } finally {
    await search.close();
    await withScenarioDb(mongoUri, (db) => db.dropDatabase());
  }
});

test('bulk-saved chats written while Meili is offline reconcile below threshold on startup @scenario:offline-bulk-writes-reconcile-below-threshold-on-startup', async () => {
  test.setTimeout(120_000);
  const mongoUri = scenarioMongoUri();
  const userId = randomBytes(12).toString('hex');
  const existingConvoId = randomUUID();
  const existingMessageId = randomUUID();
  const search = await startFakeSearch({
    messages: searchIndex('messageId', [
      { messageId: existingMessageId, conversationId: existingConvoId, user: userId, text: 'seed' },
    ]),
    convos: searchIndex('conversationId', [
      { conversationId: existingConvoId, user: userId, title: 'Seed Chat' },
    ]),
  });

  try {
    await withScenarioDb(mongoUri, async (db) => {
      await db.collection('conversations').insertOne({
        conversationId: existingConvoId,
        user: userId,
        title: 'Seed Chat',
        endpoint: 'openAI',
        expiredAt: null,
        _meiliIndex: true,
        _meiliIndexSchemaVersion: 1,
      });
      await db.collection('messages').insertOne({
        messageId: existingMessageId,
        conversationId: existingConvoId,
        user: userId,
        sender: 'User',
        isCreatedByUser: true,
        text: 'seed',
        expiredAt: null,
        _meiliIndex: true,
        _meiliIndexSchemaVersion: 1,
      });
    });

    search.setUnavailable(true);
    const raw = await runDriver(mongoUri, search.url, 'offline-import', { userId });
    const output = parseDriverResult<{
      importedConversationId: string;
      importedMessageIds: string[];
      convoProgress: { pendingIndexing: number; totalProcessed: number; totalDocuments: number };
      messageProgress: { pendingIndexing: number; totalProcessed: number; totalDocuments: number };
    }>(raw);

    expect(output.convoProgress).toMatchObject({
      totalProcessed: 1,
      totalDocuments: 2,
      pendingIndexing: 1,
    });
    expect(output.messageProgress).toMatchObject({
      totalProcessed: 1,
      totalDocuments: 3,
      pendingIndexing: 2,
    });

    // Bring Meilisearch back online and run startup indexSync with MEILI_SYNC_THRESHOLD=1000.
    search.setUnavailable(false);
    await runDriver(mongoUri, search.url, 'sync');

    expect(
      search.indexes.get('convos')!.documents.get(output.importedConversationId),
    ).toMatchObject({
      conversationId: output.importedConversationId,
      user: userId,
      title: 'Offline Imported Chat',
    });
    const indexedTexts = output.importedMessageIds.map((id) =>
      String(search.indexes.get('messages')!.documents.get(id)?.text ?? ''),
    );
    expect(indexedTexts).toEqual(['Offline imported zebrafish notes', 'Reconciled after restart']);
  } finally {
    await search.close();
    await withScenarioDb(mongoUri, (db) => db.dropDatabase());
  }
});
