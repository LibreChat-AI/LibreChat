import express from 'express';
import request from 'supertest';
import { ContentTypes, FileSources } from 'librechat-data-provider';
import type { SseStreamTelemetry } from '~/telemetry/stream';
import type { GenerationJob } from '~/types/stream';
import type { ServerRequest } from '~/types';
import {
  getAzureResponseEndpoint,
  sanitizeAzureAgent,
  sanitizeAzureAvatar,
  createAzureReplacer,
  createImageReplacer,
  sanitizeAzureFile,
  sanitizeAzureMessages,
  sanitizeAzureUser,
  toClientImageURL,
} from './response';
import { createReplayWriter } from '~/stream/replay';
import { sendEvent } from '~/utils/events';

const base = 'https://account.blob.core.windows.net/files';
const signed = `${base}/images/owner/avatar.png?sv=1&sig=placeholder&manual=true`;

test('keeps only the manual flag for an avatar at the configured container', () => {
  const endpoint = getAzureResponseEndpoint({
    AZURE_STORAGE_CONNECTION_STRING:
      'DefaultEndpointsProtocol=https;AccountName=account;SharedAccessSignature=sv=1&sig=placeholder',
  });
  expect(sanitizeAzureAvatar({ avatar: signed }, endpoint)).toEqual({
    avatar: `${base}/images/owner/avatar.png?manual=true`,
  });
  expect(sanitizeAzureUser({ id: 'owner', avatar: signed }, endpoint)).toEqual({
    id: 'owner',
    avatar: `${base}/images/owner/avatar.png?manual=true`,
  });
  expect(
    sanitizeAzureAvatar({ avatar: 'https://other.example/a?sig=placeholder' }, endpoint),
  ).toEqual({
    avatar: 'https://other.example/a?sig=placeholder',
  });
});

test('cleans only Azure-sourced files, agents and message attachments', () => {
  const file = { source: FileSources.azure_blob, filepath: signed };
  expect(sanitizeAzureFile(file).filepath).toBe(`${base}/images/owner/avatar.png`);
  expect(sanitizeAzureFile({ ...file, source: FileSources.s3 })).toEqual({
    ...file,
    source: FileSources.s3,
  });
  expect(sanitizeAzureAgent({ avatar: file }).avatar?.filepath).toBe(
    `${base}/images/owner/avatar.png?manual=true`,
  );
  expect(
    sanitizeAzureMessages(
      [
        {
          content: [{ type: ContentTypes.STEER, steer: 'use this', files: [{ filepath: signed }] }],
        },
      ],
      base,
    )[0].content?.[0],
  ).toMatchObject({ files: [{ filepath: `${base}/images/owner/avatar.png` }] });
  expect(sanitizeAzureMessages([{ content: [null, 'text', 0] }] as never)[0].content).toEqual([
    null,
    'text',
    0,
  ]);
  const sourceLess = { filepath: signed };
  const attachment = {
    ...sourceLess,
    filename: 'avatar.png',
    conversationId: 'conversation',
    expiresAt: 0,
    messageId: 'message',
    toolCallId: 'tool',
  };
  expect(
    sanitizeAzureMessages([{ files: [sourceLess], attachments: [attachment] }], base)[0],
  ).toEqual({
    files: [{ filepath: `${base}/images/owner/avatar.png` }],
    attachments: [{ ...attachment, filepath: `${base}/images/owner/avatar.png` }],
  });
  expect(sanitizeAzureMessages([{ files: [sourceLess], attachments: [attachment] }])[0]).toEqual({
    files: [sourceLess],
    attachments: [attachment],
  });
  expect(sanitizeAzureMessages([{ files: [file] }])[0].files?.[0].filepath).toBe(
    `${base}/images/owner/avatar.png`,
  );
});

test('keeps null and primitive stored files and attachments without breaking Azure filtering', () => {
  const clean = `${base}/images/owner/avatar.png`;
  const entry = { source: FileSources.azure_blob, filepath: signed };
  const history = [{ files: [null, 'text', 0, entry], attachments: [null, 'text', 0, entry] }];
  const [message] = sanitizeAzureMessages(history as never);
  expect(message.files).toEqual([null, 'text', 0, { ...entry, filepath: clean }]);
  expect(message.attachments).toEqual([null, 'text', 0, { ...entry, filepath: clean }]);
  expect(history[0].files[3]).toBe(entry);
  expect(
    sanitizeAzureMessages([
      { files: [null, 'text', 0], attachments: [null, 'text', 0] },
    ] as never)[0],
  ).toEqual({
    files: [null, 'text', 0],
    attachments: [null, 'text', 0],
  });
});

describe('private container responses', () => {
  const env = process.env;
  const owner = '65cfb246f7ecadb8b1e8036c';
  const blob = `${base}/images/${owner}`;
  const sas = 'BlobEndpoint=https://account.blob.core.windows.net/;SharedAccessSignature=sv=1';
  const endpoint = `${base}/`;
  const respond = () => {
    const file = { source: FileSources.azure_blob, filepath: `${blob}/f1__my%20photo.webp` };
    return {
      file: sanitizeAzureFile(file).filepath,
      upload: sanitizeAzureFile({ ...file, filepath: `${base}/uploads/${owner}/f2__doc.pdf` })
        .filepath,
      user: sanitizeAzureUser({ avatar: `${blob}/avatar-1.png?manual=true` }, endpoint).avatar,
      agent: sanitizeAzureAgent({
        avatar: { source: FileSources.azure_blob, filepath: `${blob}/agent-a-avatar-1.png` },
      }).avatar?.filepath,
      message: sanitizeAzureMessages([{ files: [file] }], endpoint)[0].files?.[0].filepath,
    };
  };

  afterEach(() => {
    process.env = env;
  });

  test.each<[string, NodeJS.ProcessEnv]>([
    ['SAS', { AZURE_STORAGE_CONNECTION_STRING: sas }],
    ['account key', { AZURE_STORAGE_CONNECTION_STRING: 'AccountName=account;AccountKey=a2V5' }],
    ['managed identity', { AZURE_STORAGE_ACCOUNT_NAME: 'account' }],
  ])('points images and avatars at the authorized app route with %s', (_name, credential) => {
    process.env = { ...env, ...credential, AZURE_STORAGE_PUBLIC_ACCESS: 'false' };
    expect(respond()).toEqual({
      file: `/images/${owner}/f1__my%20photo.webp`,
      upload: `${base}/uploads/${owner}/f2__doc.pdf`,
      user: `/images/${owner}/avatar-1.png?manual=true`,
      agent: `/images/${owner}/agent-a-avatar-1.png`,
      message: `/images/${owner}/f1__my%20photo.webp`,
    });
  });

  test('gives every serialized reference the app route and leaves the records alone', () => {
    process.env = {
      ...env,
      AZURE_STORAGE_ACCOUNT_NAME: 'account',
      AZURE_STORAGE_PUBLIC_ACCESS: 'false',
    };
    const image = `${blob}/f1__my%20photo.webp`;
    const record = {
      text: image,
      attachments: [{ filepath: `${base}/uploads/${owner}/f3__chart.png` }],
      content: [{ image_file: { filepath: image } }, { files: [{ filepath: `${image}?v=1` }] }],
      author: { avatar: `${blob}/avatar-1.png?manual=true` },
      icons: [{ iconURL: image }, { avatarUrl: image }, { preview: image }],
      others: [
        { filepath: `${base}/uploads/${owner}/f2__doc.pdf` },
        { filepath: 'https://other.blob.core.windows.net/files/images/a/b.png' },
        { avatar: `${base}/images/${owner}/%E0%A4%A.png` },
      ],
    };
    const before = structuredClone(record);

    expect(JSON.parse(JSON.stringify(record, createAzureReplacer(process.env)))).toEqual({
      text: image,
      attachments: [{ filepath: `/images/${owner}/f3__chart.png` }],
      content: [
        { image_file: { filepath: `/images/${owner}/f1__my%20photo.webp` } },
        { files: [{ filepath: `/images/${owner}/f1__my%20photo.webp` }] },
      ],
      author: { avatar: `/images/${owner}/avatar-1.png?manual=true` },
      icons: ['iconURL', 'avatarUrl', 'preview'].map((key) => ({
        [key]: `/images/${owner}/f1__my%20photo.webp`,
      })),
      others: record.others,
    });
    expect(record).toEqual(before);
  });

  test('serializes JSON, live events and replayed events with the same app setting', async () => {
    const event = { event: 'attachment', data: { filepath: `${blob}/f1.png`, toolCallId: 't1' } };
    const before = structuredClone(event);
    const app = express();
    app.set(
      'json replacer',
      createAzureReplacer({
        AZURE_STORAGE_ACCOUNT_NAME: 'account',
        AZURE_STORAGE_PUBLIC_ACCESS: 'false',
      }),
    );
    app.get('/json', (_req, res) => {
      res.json(event);
    });
    app.get('/events', (req, res) => {
      const job = { metadata: { userId: owner } } as unknown as GenerationJob;
      const telemetry = { recordWrite: () => undefined } as unknown as SseStreamTelemetry;
      sendEvent(res, event);
      createReplayWriter(req as ServerRequest, res, job, telemetry, 2)(event);
      res.end();
    });

    const json = await request(app).get('/json');
    const events = await request(app).get('/events').buffer(true);

    const sent = { ...event, data: { ...event.data, filepath: `/images/${owner}/f1.png` } };
    expect(json.body).toEqual(sent);
    expect(events.text ?? events.body.toString()).toBe(
      `event: message\ndata: ${JSON.stringify(sent)}\n\n`.repeat(2),
    );
    expect(event).toEqual(before);
  });

  test('keeps the blob URL for a public container', () => {
    process.env = {
      ...env,
      AZURE_STORAGE_CONNECTION_STRING: sas,
      AZURE_STORAGE_PUBLIC_ACCESS: 'true',
    };
    expect(createAzureReplacer(process.env)).toBeUndefined();
    expect(respond()).toEqual({
      file: `${blob}/f1__my%20photo.webp`,
      upload: `${base}/uploads/${owner}/f2__doc.pdf`,
      user: `${blob}/avatar-1.png?manual=true`,
      agent: `${blob}/agent-a-avatar-1.png`,
      message: `${blob}/f1__my%20photo.webp`,
    });
  });

  test('rewrites S3 image and avatar URLs across variants while preserving other URLs', async () => {
    const awsEnv = { AWS_BUCKET_NAME: 'test-bucket', AWS_REGION: 'us-east-1' };
    const customEnv = {
      AWS_BUCKET_NAME: 'stand-in',
      AWS_REGION: 'us-east-1',
      AWS_ENDPOINT_URL: 'http://127.0.0.1:9000/s3/',
      AWS_FORCE_PATH_STYLE: 'true',
    };
    const sig =
      '?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Date=20250101T000000Z&X-Amz-Expires=120&X-Amz-Signature=expired';
    const record = {
      text: `https://test-bucket.s3.us-east-1.amazonaws.com/images/${owner}/f1__red.webp${sig}`,
      files: [
        {
          filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/images/${owner}/f1__photo%20%281%29.webp${sig}`,
        },
        {
          filepath: `https://s3.us-east-1.amazonaws.com/test-bucket/t/tenant-a/uploads/${owner}/f2__chart.png${sig}`,
        },
        {
          filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/uploads/${owner}/f3__doc.pdf${sig}`,
        },
        {
          filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/uploads/${owner}/f4__icon.svg${sig}`,
        },
      ],
      author: {
        avatar: `https://test-bucket.s3.amazonaws.com/t/tenant-a/avatars/${owner}/avatar-1.png${sig}`,
      },
      agent: {
        avatar: {
          filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/avatars/${owner}/agent-a-avatar-1.png${sig}`,
        },
      },
      unchanged: [
        { filepath: `https://d123.cloudfront.net/i/images/${owner}/f1__red.webp` },
        {
          filepath: `https://other-bucket.s3.us-east-1.amazonaws.com/images/${owner}/f1__red.webp`,
        },
        {
          filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/images/${owner}/..%2Fsecret.png`,
        },
        { filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/images/${owner}/%E0%A4%A.png` },
      ],
    };
    const before = structuredClone(record);

    expect(JSON.parse(JSON.stringify(record, createImageReplacer(awsEnv)))).toEqual({
      text: record.text,
      files: [
        { filepath: `/images/${owner}/f1__photo%20(1).webp` },
        { filepath: `/images/${owner}/f2__chart.png` },
        { filepath: record.files[2].filepath },
        { filepath: record.files[3].filepath },
      ],
      author: { avatar: `/images/${owner}/avatar-1.png` },
      agent: { avatar: { filepath: `/images/${owner}/agent-a-avatar-1.png` } },
      unchanged: record.unchanged,
    });
    expect(record).toEqual(before);

    expect(
      toClientImageURL(
        `http://127.0.0.1:9000/s3/stand-in/images/${owner}/caf%C3%A9.png${sig}`,
        customEnv,
      ),
    ).toBe(`/images/${owner}/caf%C3%A9.png`);
    expect(
      toClientImageURL(
        `https://stand-in.127.0.0.1:9000/s3/images/${owner}/red.png${sig}`,
        customEnv,
      ),
    ).toBe(`https://stand-in.127.0.0.1:9000/s3/images/${owner}/red.png${sig}`);
    expect(createImageReplacer({})).toBeUndefined();

    const app = express();
    app.set('json replacer', createImageReplacer(awsEnv));
    const event = {
      event: 'attachment',
      data: {
        filepath: `https://test-bucket.s3.us-east-1.amazonaws.com/images/${owner}/f1__gen.png${sig}`,
      },
    };
    app.get('/events', (req, res) => {
      const job = { metadata: { userId: owner } } as unknown as GenerationJob;
      const telemetry = { recordWrite: () => undefined } as unknown as SseStreamTelemetry;
      sendEvent(res, event);
      createReplayWriter(req as ServerRequest, res, job, telemetry, 2)(event);
      res.end();
    });
    const events = await request(app).get('/events').buffer(true);
    const sent = { ...event, data: { filepath: `/images/${owner}/f1__gen.png` } };
    expect(events.text ?? events.body.toString()).toBe(
      `event: message\ndata: ${JSON.stringify(sent)}\n\n`.repeat(2),
    );
  });
});
