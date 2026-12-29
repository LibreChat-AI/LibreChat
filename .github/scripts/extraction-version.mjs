/**
 * Fails a release pull request that names a version of the document service with other content than
 * the newest one. Every build of code-interpreter gets a number, also without a change to the service.
 * `test-extraction-compose.mjs` keeps the other places equal to the chart's.
 *
 * Usage: node .github/scripts/extraction-version.mjs
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const REGISTRY = 'https://ghcr.io';
const IMAGE = 'librechat-ai/code-interpreter-extraction';
const CHART = new URL('../../helm/librechat/templates/_helpers.tpl', import.meta.url);
const MANIFESTS = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.oci.image.manifest.v1+json',
].join(', ');

/** The version in the chart's defaults. */
export function named(chart) {
  const match = /code-interpreter-extraction\r?\n\s+tag: "(\d+\.\d+)"/.exec(chart);
  if (!match) throw new Error('The chart names no version of the document service');
  return match[1];
}

/** The newest version with the protocol of `version`. Another protocol needs a change here first. */
export function newest(version, tags) {
  const [series] = version.split('.');
  const numbers = tags
    .filter((tag) => new RegExp(`^${series}\\.\\d+$`).test(tag))
    .map((tag) => Number(tag.split('.')[1]));
  if (numbers.length === 0) throw new Error(`The registry has no version ${series}.x`);
  return `${series}.${Math.max(...numbers)}`;
}

async function get(url, token) {
  const headers = { Accept: MANIFESTS, ...(token && { Authorization: `Bearer ${token}` }) };
  const response = await fetch(url, { headers, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`${url} answered ${response.status}`);
  return response;
}

/** The registry answers without a login, but wants a token that anybody gets. */
export async function readToken(request = get) {
  const scope = `${REGISTRY}/token?scope=repository:${IMAGE}:pull`;
  return (await (await request(scope)).json()).token;
}

/** Every tag of the image. The registry hands them out in pages. */
export async function readTags(token, request = get) {
  const tags = [];
  let next = `/v2/${IMAGE}/tags/list?n=1000`;
  while (next) {
    const response = await request(new URL(next, REGISTRY).href, token);
    tags.push(...(await response.json()).tags);
    next = /<([^>]+)>;\s*rel="next"/.exec(response.headers.get('link') ?? '')?.[1];
  }
  return tags;
}

/** The file layers of a version for each platform. Two versions with the same ones are the same service. */
export async function readLayers(version, token, request = get) {
  const manifest = async (name) =>
    (await request(`${REGISTRY}/v2/${IMAGE}/manifests/${name}`, token)).json();
  const { manifests } = await manifest(version);
  const builds = await Promise.all(
    manifests
      .filter(({ platform }) => platform.os === 'linux')
      .map(async ({ digest, platform }) => {
        const { layers } = await manifest(digest);
        return `${platform.architecture} ${layers.map((layer) => layer.digest).join(' ')}`;
      }),
  );
  return builds.sort().join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const version = named(readFileSync(CHART, 'utf8'));
  const token = await readToken();
  const latest = newest(version, await readTags(token));
  const [used, offered] = await Promise.all(
    [version, latest].map((name) => readLayers(name, token)),
  );
  if (used !== offered) {
    console.error(
      `::error::This release names version ${version} of the document service, and ${latest} has changes. ` +
        'Name it in the places that .github/scripts/test-extraction-compose.mjs lists.',
    );
    process.exitCode = 1;
  } else {
    console.log(`Version ${version} of the document service is the same as the newest, ${latest}.`);
  }
}
