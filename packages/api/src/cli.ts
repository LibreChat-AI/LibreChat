/**
 * Build entry shim for the `@librechat/api/cli` subpath export.
 * Re-exports Redis-free database, config, and maintenance CLI helpers without loading
 * the main server barrel (which eagerly connects Redis clients and rate-limiter stores).
 */
export { buildMongoConnectionOptions, createMongoConnector } from './db/connect';
export { logIndexes } from './cache/keyvMongo';
export { instrumentMongooseQueryMetrics } from './app/metrics';
export {
  runCodeUploadRecoveryCommand,
  CODE_UPLOAD_RECOVERY_USAGE,
} from './files/codeUploadRecovery';
export { runFileEmbeddingRecovery } from './files/embeddingRecovery';
export { runSkillUploadRecoveryCommand } from './skills/recoveryCli';
export { runCodeSetupCommand, CODE_SETUP_USAGE } from './code/operator';
export { readCodeBridgeSecret } from './code/bridge';
export {
  assertCodeApiJwtSigningReady,
  isCodeApiJwtAuthEnabled,
  mintCodeApiToken,
} from './auth/codeapi';
export { runPostgresCommand } from './app/postgres';
export { createCustomConfigLoader } from './app/loader';
export { recordLoadedConfig } from './app/runtime';
export { redactConfigSecretMaps } from './admin/secrets';
export { loadYaml } from './utils/yaml';
export { TOOL_RESOURCE_KEYS, collectToolResourceFileIds } from './agents/orphans';
