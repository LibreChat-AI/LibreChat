/**
 * Survives a failover and a crash. A connection string cannot weaken it. When no majority confirms
 * in time, the write stands but the caller gets an error instead of waiting for a missing server.
 */
export const DURABLE_WRITE: { w: 'majority'; j: true; wtimeoutMS: number } = {
  w: 'majority',
  j: true,
  wtimeoutMS: 10_000,
};
