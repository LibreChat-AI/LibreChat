import { Worker } from 'node:worker_threads';

/** Reads a record with the C2PA package itself, outside Jest's module system. */
const READER = `
const { parentPort, workerData } = require('node:worker_threads');
const { readFileSync } = require('node:fs');
const { initSync, WasmReader } = require('@contentauth/c2pa-wasm');
initSync({ module: readFileSync(require.resolve('@contentauth/c2pa-wasm/c2pa.wasm')) });
const settings = JSON.stringify({ verify: { verify_trust: false } });
WasmReader.fromBytes(workerData.type, workerData.bytes, settings)
  .then((reader) => parentPort.postMessage(reader.json()))
  .catch((error) => parentPort.postMessage(JSON.stringify({ error: String(error) })));
`;

export interface CredentialRecord {
  error?: string;
  state?: string;
  /** Every action name in the active record, in order. */
  actions?: string[];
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
      const store = JSON.parse(json);
      if (store.error) {
        resolve({ error: store.error });
        return;
      }
      const {
        assertions,
        ingredients = [],
        signature_info: signature,
      } = store.manifests[store.active_manifest] as {
        ingredients?: { relationship: string }[];
        signature_info: { alg?: string; time?: string };
        assertions: {
          label: string;
          data: { actions: { action: string; digitalSourceType?: string }[] };
        }[];
      };
      const actions = assertions
        .filter(({ label }) => label.startsWith('c2pa.actions'))
        .flatMap(({ data }) => data.actions);
      resolve({
        state: store.validation_state,
        actions: actions.map(({ action }) => action),
        sourceType: actions.find((action) => action.digitalSourceType)?.digitalSourceType,
        records: Object.keys(store.manifests).length,
        ingredients: ingredients.map(({ relationship }) => relationship),
        algorithm: signature.alg,
        stampedAt: signature.time,
      });
    });
  });
}
