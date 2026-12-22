/**
 * Serves the workbench: the chat drawn from its sources in a host-like page, updating on save.
 *
 *   npm run workbench            replayed turns only
 *   npm run workbench -- --live  also offers `backend=live`, a LibreChat that is already running
 *
 * With `--live`, WORKBENCH_BACKEND is its address (http://localhost:3080) and WORKBENCH_TOKEN an
 * access token, for when the browser holds no session there.
 */

import { parseArgs } from 'node:util';
import { createServer } from 'vite';

import { prepare } from './prepare.mts';
import { forward } from './forward.mts';

const { values: options } = parseArgs({ options: { live: { type: 'boolean', default: false } } });
const { WORKBENCH_BACKEND = 'http://localhost:3080', WORKBENCH_TOKEN } = process.env;

prepare();
const server = await createServer({
  configFile: `${import.meta.dirname}/vite.config.mts`,
  ...(options.live && {
    define: { __LIVE__: 'true' },
    server: { proxy: forward(WORKBENCH_BACKEND, WORKBENCH_TOKEN) },
  }),
});
await server.listen();
server.printUrls();
if (options.live) console.log(`  ➜  Live:    ${WORKBENCH_BACKEND}`);
