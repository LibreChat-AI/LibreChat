import { allowsProtectedTrace, allowsProtectedTraceContent } from './telemetry';

describe('allowsProtectedTraceContent', () => {
  const write = {
    scope: 'central',
    scopeId: 'central',
    tenantId: 'tenant-1',
    traceId: 'trace-1',
    masked: true,
  } as const;

  it('admits a masked trace to the central and the tenant destination', () => {
    expect(allowsProtectedTraceContent(write)).toBe(true);
    expect(allowsProtectedTraceContent({ ...write, scope: 'tenant', scopeId: 'us' })).toBe(true);
    expect(allowsProtectedTraceContent({ ...write, tenantId: undefined })).toBe(true);
  });

  it('refuses a trace whose mask is not installed', () => {
    expect(allowsProtectedTraceContent({ ...write, masked: false })).toBe(false);
  });

  it('refuses a write that names no destination or no trace', () => {
    expect(allowsProtectedTraceContent({ ...write, scopeId: '' })).toBe(false);
    expect(allowsProtectedTraceContent({ ...write, traceId: '' })).toBe(false);
  });

  it('leaves the host telemetry gate closed', () => {
    expect(allowsProtectedTrace()).toBe(false);
    expect(allowsProtectedTrace('tenant-1', 'trace-1')).toBe(false);
  });
});
