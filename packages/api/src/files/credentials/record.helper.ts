import { Worker } from 'node:worker_threads';

/** Reads a record with the C2PA package itself, outside Jest's module system. */
const READER = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { initSync, WasmReader } = require('@contentauth/c2pa-wasm');
initSync({ module: readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm')) });
const settings = JSON.stringify({ verify: { verify_trust: false } });
WasmReader.fromBytes(workerData.type, workerData.bytes, settings)
  .then((reader) => parentPort.postMessage(JSON.stringify([JSON.parse(reader.json()), JSON.parse(reader.crJson())])))
  .catch((error) => parentPort.postMessage(JSON.stringify([{ error: String(error) }])));
`;

export interface CredentialRecord {
  error?: string;
  state?: string;
  /** Every action name in the active record, in order. */
  actions?: string[];
  /** The lists that hold them: whether each is the signer's own, and whether it is complete. */
  actionLists?: { created: boolean; complete?: boolean; actions: string[] }[];
  /** For each action that names ingredients, how those relate to the image. */
  placements?: Record<string, string[]>;
  /** What the signer states itself, as JSON, and the names of everything it took from others. */
  created?: string;
  gathered?: string[];
  sourceType?: string;
  /** Number of records in the file, the original's included. */
  records?: number;
  /** How the active record's ingredients relate to the image. */
  ingredients?: string[];
  algorithm?: string;
  /** The time a time stamp server vouches for. */
  stampedAt?: string;
}

export function readRecord(bytes: Buffer, type = 'image/png'): Promise<CredentialRecord> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(READER, { eval: true, workerData: { bytes, type }, execArgv: [] });
    worker.on('error', reject);
    worker.on('message', (json: string) => {
      const [store, claims] = JSON.parse(json);
      if (store.error) {
        resolve({ error: store.error });
        return;
      }
      const {
        assertions,
        ingredients = [],
        signature_info: signature,
      } = store.manifests[store.active_manifest] as {
        ingredients?: { relationship: string; label: string }[];
        signature_info: { alg?: string; time?: string };
        assertions: {
          label: string;
          created?: boolean;
          data: {
            allActionsIncluded?: boolean;
            actions: {
              action: string;
              digitalSourceType?: string;
              parameters?: { ingredients?: { url: string }[] };
            }[];
          };
        }[];
      };
      const lists = assertions.filter(({ label }) => label.startsWith('c2pa.actions'));
      const actions = lists.flatMap(({ data }) => data.actions);
      const relationOf = ({ url }: { url: string }) =>
        ingredients.find(({ label }) => url.endsWith(`/${label}`))?.relationship ?? url;
      /** The raw claim, because only it tells for every statement whose it is. */
      const { assertions: stated, 'claim.v2': claim } = claims.manifests[0] as {
        assertions: Record<string, object>;
        'claim.v2': Record<'created_assertions' | 'gathered_assertions', { url: string }[]>;
      };
      const nameOf = ({ url }: { url: string }) => url.slice(url.lastIndexOf('/') + 1);
      resolve({
        state: store.validation_state,
        actions: actions.map(({ action }) => action),
        actionLists: lists.map(({ created = false, data }) => ({
          created,
          complete: data.allActionsIncluded,
          actions: data.actions.map(({ action }) => action),
        })),
        placements: Object.fromEntries(
          actions.flatMap(({ action, parameters }) =>
            parameters?.ingredients ? [[action, parameters.ingredients.map(relationOf)]] : [],
          ),
        ),
        created: JSON.stringify(
          claim.created_assertions.map(nameOf).map((name) => [name, stated[name]]),
        ),
        gathered: (claim.gathered_assertions ?? []).map(nameOf),
        sourceType: actions.find((action) => action.digitalSourceType)?.digitalSourceType,
        records: Object.keys(store.manifests).length,
        ingredients: ingredients.map(({ relationship }) => relationship),
        algorithm: signature.alg,
        stampedAt: signature.time,
      });
    });
  });
}
