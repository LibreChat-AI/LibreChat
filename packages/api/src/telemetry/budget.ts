/** Set before either tracer provider loads; Langfuse uses a separate provider. */
export function applyTraceExportDefaults(env: NodeJS.ProcessEnv = process.env): void {
  env.OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT ??= '8192';
  env.OTEL_BSP_MAX_QUEUE_SIZE ??= '512';
  env.OTEL_BSP_MAX_EXPORT_BATCH_SIZE ??= '64';
  env.LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES ??= '8388608';
}
