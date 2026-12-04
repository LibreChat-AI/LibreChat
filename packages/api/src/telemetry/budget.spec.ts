import { applyTraceExportDefaults } from './budget';

describe('trace export defaults', () => {
  it('bounds attribute values and the span queue, export batch, and Langfuse batch size', () => {
    const env = {};
    applyTraceExportDefaults(env);
    expect(env).toEqual({
      OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: '8192',
      OTEL_BSP_MAX_QUEUE_SIZE: '512',
      OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '64',
      LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES: '8388608',
    });
  });

  it('preserves explicit limits, including span-specific settings', () => {
    const env = {
      OTEL_ATTRIBUTE_VALUE_LENGTH_LIMIT: '4096',
      OTEL_SPAN_ATTRIBUTE_VALUE_LENGTH_LIMIT: '1024',
      OTEL_BSP_MAX_QUEUE_SIZE: '256',
      OTEL_BSP_MAX_EXPORT_BATCH_SIZE: '32',
      LANGFUSE_OTEL_MAX_BATCH_SIZE_BYTES: '4194304',
    };
    const expected = { ...env };
    applyTraceExportDefaults(env);
    expect(env).toEqual(expected);
  });
});
