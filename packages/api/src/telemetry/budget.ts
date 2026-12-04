/**
 * These are upstream SDK startup settings, not reloadable app config. The Node
 * SDK must instrument HTTP and MongoDB before their modules load, and agents
 * can construct its own Langfuse provider on import. Both happen before
 * librechat.yaml is resolved. Keep the SDK's environment override contract so
 * both providers get the same limits on their first span.
 */
export function applyTraceExportDefaults(env: NodeJS.ProcessEnv = process.env): void {
  env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT ??= '8192';
  env.OTEL_BSP_MAX_QUEUE_SIZE ??= '512';
  env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE ??= '64';
  env.LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES ??= '8388608';
}
