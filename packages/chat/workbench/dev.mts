/**
 * Serves the workbench: the chat drawn from its sources in a host-like page, updating on save.
 *
 *   npm run workbench            replayed turns only
 *   npm run workbench -- --live  also forwards `?backend=live` to a running LibreChat
 */

import { createServer } from 'vite';

import { prepare } from './prepare.mts';

prepare();
const server = await createServer({
  configFile: `${import.meta.dirname}/vite.config.mts`,
});
await server.listen();
server.printUrls();
