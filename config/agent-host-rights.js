/**
 * Prints the MongoDB privileges of the process that executes agent runs (`npm run agent-host`),
 * as `createRole` and `updateRole` take them. A deployment that renames the collections of the
 * agent checkpoints has to rename them here too.
 *
 *   npm run --silent agent-host:rights -- LibreChat
 */
const { createRunPrivileges } = require('@librechat/api');

const [database = 'LibreChat'] = process.argv.slice(2);
const privileges = JSON.stringify(createRunPrivileges(database), null, 2);
process.stdout.write(`${privileges}\n`, () => process.exit(0));
