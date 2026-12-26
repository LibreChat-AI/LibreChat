const fs = require('fs');
const path = require('path');
require('dotenv').config({ path: path.resolve(__dirname, '..', '.env') });
const {
  runCodeSetupCommand,
  readCodeBridgeSecret,
  mintCodeApiToken,
  isCodeApiJwtAuthEnabled,
  assertCodeApiJwtSigningReady,
} = require('@librechat/api/cli');
const { askQuestion, exitWhenFlushed } = require('./helpers');

runCodeSetupCommand(process.argv.slice(2), {
  configPath: process.env.CONFIG_PATH || path.resolve(__dirname, '..', 'librechat.yaml'),
  interactive: process.stdin.isTTY === true && process.stdout.isTTY === true,
  container: fs.existsSync('/.dockerenv'),
  publicURL: process.env.DOMAIN_CLIENT,
  readSecret: readCodeBridgeSecret,
  signingEnabled: isCodeApiJwtAuthEnabled,
  assertSigningReady: assertCodeApiJwtSigningReady,
  signToken: () => mintCodeApiToken({ user: { id: 'librechat-setup-check' } }),
  ask: askQuestion,
  write: console.log,
}).then((code) => {
  process.exitCode = code;
  return exitWhenFlushed();
});
