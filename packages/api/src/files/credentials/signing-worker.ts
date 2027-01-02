import { fetch } from 'undici';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { parentPort } from 'node:worker_threads';
import { initSync, WasmBuilder, WasmReader } from '@contentauth/c2pa-wasm';
import type { CoseSigner, SigningAlgorithm, StampRequest } from './cose';
import { createCoseSigner, DOES_NOT_FIT } from './cose';
import { getEnvProxyDispatcher } from '~/utils/proxy';
import { FileReaderSync, SyncBlob } from './blob';

/**
 * How the image came to be, as far as the server knows:
 * - `generated`: one of our tools asked a model for a new image.
 * - `edited`: one of our tools asked a model to change images it was given.
 * - `returned`: a tool returned it, and nothing more is known (every MCP image).
 */
export type ImageSource = 'generated' | 'edited' | 'returned';

export interface SignJob {
  id: number;
  image: Uint8Array;
  type: string;
  /** The bytes the tool returned; absent when they are too large to read. */
  original?: Uint8Array;
  /** Read from the bytes; absent when they are not a supported image. */
  originalType?: string;
  /** The picture an area edit was made from. Its bytes are absent when they are too large to read. */
  parent?: { data?: Uint8Array; type?: string };
  source: ImageSource;
  /** `image` is what the service returned: nothing has changed it, recorded or not. */
  unchanged?: boolean;
  actions: { action: string; description?: string; digitalSourceType?: string }[];
  version: string;
  alg: SigningAlgorithm;
  key: string;
  chain: string;
  timestampUrl?: string;
  /** Monotonic deadline in milliseconds shared with the parent thread. */
  deadline: number;
}

/** The first two hold for the key and certificate whatever the image. */
export type SignFailure = 'certificate_refused' | 'chain_too_long' | 'sign_failed';

export type SignReply =
  | { id: number; ok: true; image: Uint8Array; stamp?: boolean }
  | { id: number; ok: false; code: SignFailure };

const SOURCE_TYPES = {
  generated: 'http://cv.iptc.org/newscodes/digitalsourcetype/trainedAlgorithmicMedia',
  edited: 'http://cv.iptc.org/newscodes/digitalsourcetype/compositeWithTrainedAlgorithmicMedia',
};

/** Nothing here may reach the network or a trust list; both are the reader's concern. */
const CONTEXT = JSON.stringify({
  verify: {
    verify_trust: false,
    ocsp_fetch: false,
    remote_manifest_fetch: false,
    verify_after_sign: true,
  },
});

const MAX_GROWTH_BYTES = 5 * 1024 * 1024;
const MAX_STAMP_MS = 5_000;
/** Kept back from the time stamp call so the image can still be finished before the deadline. */
const FINISH_MS = 2_000;

const NS_PER_MS = BigInt(1_000_000);
const now = (): number => Number(process.hrtime.bigint() / NS_PER_MS);

/** What the module reports for a file without a record, as opposed to one it cannot read. */
const NO_RECORD = 'C2pa(JumbfNotFound)';

/** The C2PA status code in the module's error when a certificate does not fit its profile. */
const CERTIFICATE_REFUSED = 'signingCredential.invalid';

/** The time stamp call below imports its own `fetch`, so this only stops the C2PA module. */
const refuse = () => Promise.reject(new TypeError('Network access is disabled'));
Object.assign(globalThis, { FileReaderSync, fetch: refuse });
initSync({ module: readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm')) });

type RecordState = 'present' | 'absent' | 'unreadable';

function describeFailure(error: unknown): SignFailure {
  const text = String(error);
  if (text.includes(CERTIFICATE_REFUSED)) {
    return 'certificate_refused';
  }
  return text.includes(DOES_NOT_FIT) ? 'chain_too_long' : 'sign_failed';
}

async function readRecordState(job: SignJob): Promise<RecordState> {
  if (!job.original || !job.originalType) {
    return 'unreadable';
  }
  try {
    const blob = new SyncBlob(job.original, job.originalType);
    (await WasmReader.fromBlob(job.originalType, blob, CONTEXT)).free();
    return 'present';
  } catch (error) {
    return error === NO_RECORD ? 'absent' : 'unreadable';
  }
}

/** The module states a time only for a stamp it could read and that covers this very signature. */
async function hasStampTime(image: Uint8Array, type: string): Promise<boolean> {
  const reader = await WasmReader.fromBlob(type, new SyncBlob(image, type), CONTEXT);
  try {
    const manifest: { signature_info?: { time?: string } } = reader.activeManifest();
    return manifest.signature_info?.time != null;
  } finally {
    reader.free();
  }
}

function createStampRequest(url: string, deadline: number): StampRequest {
  return async (query) => {
    const remaining = deadline - now();
    const reserve = Math.min(FINISH_MS, remaining / 2);
    const budget = Math.floor(Math.min(MAX_STAMP_MS, remaining - reserve));
    if (budget <= 0) {
      throw new Error('Not enough time left for a time stamp');
    }
    const reply = await fetch(url, {
      method: 'POST',
      body: query,
      redirect: 'error',
      signal: AbortSignal.timeout(budget),
      dispatcher: getEnvProxyDispatcher(),
      headers: { 'content-type': 'application/timestamp-query' },
    });
    if (!reply.ok) {
      await reply.body?.cancel();
    }
    return reply;
  };
}

/**
 * `created` states how we made the image. The others name what it was made from: `original` carries
 * every record, `named` none, and for an area edit `service` and `source` carry only that one.
 */
type Lineage = 'created' | 'original' | 'service' | 'source' | 'named';

/** Names the part of an area edit for the module, which puts a reference to it in its place. */
const PART = 'service-result';

/**
 * An ingredient is a statement of ours, so its name and ID are too: without an ID the module takes
 * the one in the picture's own metadata, which can be any text.
 */
async function addIngredient(
  builder: WasmBuilder,
  ingredient:
    | { title: string; relationship: 'parentOf' }
    /* The module lists only a parent among our own statements unless told otherwise. */
    | { title: string; relationship: 'componentOf'; label: string; is_created: true },
  type: string | undefined,
  data: Uint8Array | undefined,
): Promise<void> {
  const described = JSON.stringify({
    ...ingredient,
    instance_id: `xmp:iid:${randomUUID()}`,
    ...(type ? { format: type } : {}),
  });
  if (data && type) {
    await builder.addIngredientFromBlob(described, type, new SyncBlob(data, type));
    return;
  }
  builder.addIngredient(described);
}

/**
 * The parent of an area edit is the picture the person selected it on, and what the service
 * returned is a part of the result. Otherwise the parent is what the service returned.
 */
async function addLineage(builder: WasmBuilder, job: SignJob, lineage: Lineage): Promise<void> {
  const parent = job.parent ?? { data: job.original, type: job.originalType };
  const whole = lineage === 'original';
  /* Added before the parent: after one named without its bytes, the module adds a second. */
  if (job.parent) {
    const data = whole || lineage === 'service' ? job.original : undefined;
    await addIngredient(
      builder,
      { title: 'Original image', relationship: 'componentOf', label: PART, is_created: true },
      job.originalType,
      data,
    );
  }
  await addIngredient(
    builder,
    { title: job.parent ? 'Source image' : 'Original image', relationship: 'parentOf' },
    parent.type,
    whole || lineage === 'source' ? parent.data : undefined,
  );
}

/** The bytes a lineage embeds, which bound how much the record can grow. */
function carriedBytes(job: SignJob, lineage: Lineage): number {
  const original = job.original?.length ?? 0;
  if (!job.parent) {
    return original;
  }
  const source = job.parent.data?.length ?? 0;
  if (lineage === 'original') {
    return source + original;
  }
  return lineage === 'source' ? source : original;
}

async function signOnce(job: SignJob, lineage: Lineage, signer: CoseSigner): Promise<Uint8Array> {
  /* A part of the image has to come with the action that put it there. */
  const placed = { action: 'c2pa.placed', parameters: { ingredientIds: [PART] } };
  const actions = job.parent ? [placed, ...job.actions] : job.actions;
  /* True only for an image that was opened and saved as it is, which the specification requires.
     Otherwise more may have happened than is listed: sharp re-encodes without an action, a service
     does not say how it made an image, and a record that is not carried along is lost. */
  const complete = job.unchanged === true && lineage === 'original' && actions.length === 0;
  /* The edits are LibreChat's own, so they go in a created actions assertion. Passing them in the
     builder definition (instead of addAction) keeps them out of gathered_assertions, which the
     specification reserves for assertions supplied by other components. */
  const builder = WasmBuilder.fromJson(
    JSON.stringify({
      claim_generator_info: [{ name: 'LibreChat', version: job.version }],
      assertions: [
        {
          label: 'c2pa.actions.v2',
          created: true,
          data: { allActionsIncluded: complete, actions },
        },
      ],
    }),
    CONTEXT,
  );
  try {
    if (lineage === 'created' && job.source !== 'returned') {
      builder.setIntent({ create: SOURCE_TYPES[job.source] });
    } else {
      builder.setIntent('edit');
      await addLineage(builder, job, lineage);
    }
    return await builder.sign(signer, [], job.type, new SyncBlob(job.image, job.type));
  } finally {
    builder.free();
  }
}

async function signJob(job: SignJob): Promise<{ image: Uint8Array; stamp?: boolean }> {
  const record = await readRecordState(job);
  let stamp: boolean | undefined;

  const run = async (lineage: Lineage): Promise<Uint8Array> => {
    const request = job.timestampUrl
      ? createStampRequest(job.timestampUrl, job.deadline)
      : undefined;
    stamp = job.timestampUrl ? false : undefined;
    const { alg, key, chain } = job;
    const onStamp = (ok: boolean): void => {
      stamp = ok;
    };
    try {
      const signer = createCoseSigner({ alg, key, chain, stamp: request, onStamp });
      const image = await signOnce(job, lineage, signer);
      if (!stamp || (await hasStampTime(image, job.type))) {
        return image;
      }
    } catch (error) {
      if (!stamp) {
        throw error;
      }
    }
    /* The server answered with an unusable token; the image is still worth signing. */
    stamp = false;
    return signOnce(job, lineage, createCoseSigner({ alg, key, chain }));
  };

  if (record === 'absent' && job.source !== 'returned' && !job.parent) {
    return { image: await run('created'), stamp };
  }
  /* An area edit has two records to carry: losing one should not cost the other. */
  const attempts: Lineage[] = job.parent ? ['original', 'service', 'source'] : ['original'];
  for (const lineage of attempts) {
    const carried = carriedBytes(job, lineage);
    if (carried === 0) {
      continue;
    }
    try {
      /* A record cannot outgrow the file it came in, so only a large original needs a trial. It
       * runs without a time stamp, which keeps the server to one request per image. */
      if (carried > MAX_GROWTH_BYTES) {
        const { alg, key, chain } = job;
        const trial = await signOnce(job, lineage, createCoseSigner({ alg, key, chain }));
        if (trial.length - job.image.length > MAX_GROWTH_BYTES) {
          continue;
        }
      }
      return { image: await run(lineage), stamp };
    } catch {
      /* What it was made from cannot be carried along; try with less of it. */
    }
  }
  return { image: await run('named'), stamp };
}

parentPort?.on('message', async (job: SignJob) => {
  let reply: SignReply;
  try {
    reply = { id: job.id, ok: true, ...(await signJob(job)) };
  } catch (error) {
    reply = { id: job.id, ok: false, code: describeFailure(error) };
  }
  parentPort?.postMessage(reply);
});
