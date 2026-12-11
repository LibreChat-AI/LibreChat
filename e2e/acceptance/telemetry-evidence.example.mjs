import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/** Read a deployment operator's atomically refreshed private telemetry export. */
export function createEvidence(env = process.env) {
  const source = env.AGENT_ACCEPTANCE_TELEMETRY;
  const owner = env.AGENT_ACCEPTANCE_OWNER;
  if (!source || !owner) throw Error('Supply a private telemetry file and authenticated owner ID.');

  async function find(surface, match, ready) {
    for (let attempt = 0; attempt < 80; attempt++) {
      const rows = JSON.parse(await readFile(source, 'utf8'));
      const row = rows.find(
        (entry) => entry.owner === owner && entry.surface === surface && match(entry),
      );
      if (row && ready(row)) return row;
      await delay(250);
    }
    throw Error('Receipt: owner-scoped operator telemetry did not reach the requested state.');
  }
  return {
    async readUsage(surface, id) {
      const { charges } = await find(
        surface,
        (row) => row.id === id,
        (row) => row.settled && Array.isArray(row.charges),
      );
      const sum = (type) =>
        charges
          .filter((row) => row.tokenType === type)
          .reduce((n, row) => n + Math.abs(row.rawAmount), 0);
      return { input: sum('prompt'), output: sum('completion') };
    },
    async verifyCancellation(surface, marker) {
      await find(
        surface,
        (row) => row.marker === marker,
        (row) => row.started && row.cancelled,
      );
      return true;
    },
    async waitForBackgroundStart(surface, marker, id) {
      await find(
        surface,
        (row) => row.marker === marker && row.id === id,
        (row) => row.started,
      );
      return true;
    },
    async recoveryFixture(surface, mode) {
      const template = env.AGENT_ACCEPTANCE_RECOVERY_PROMPT;
      const proof = env.AGENT_ACCEPTANCE_RECOVERY_PROOF;
      if (!template?.includes('{marker}') || !template.includes('{mode}') || !proof)
        throw Error('Supply a marked recovery fixture prompt and the expected completed response.');
      const marker = randomUUID();
      return {
        prompt: template.replaceAll('{marker}', marker).replaceAll('{mode}', mode),
        proof,
        async waitForActive() {
          await find(
            surface,
            (row) => row.marker === marker,
            (row) => row.started && row.tools === 1 && !row.settled,
          );
        },
        async inspect(id) {
          const row = await find(
            surface,
            (entry) => entry.marker === marker && entry.id === id,
            (entry) =>
              entry.settled && Array.isArray(entry.charges) && Number.isInteger(entry.tools),
          );
          return { tools: row.tools, cancelled: row.cancelled === true, charges: row.charges };
        },
      };
    },
  };
}
