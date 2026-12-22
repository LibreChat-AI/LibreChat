const CONFIRM_WITHIN_MS = 10_000;

/**
 * A write that survives a failover and a crash, whatever write concern the connection string sets.
 * When no majority confirms in time, the write stands but the caller gets an error instead of
 * waiting for a missing server. `wtimeoutMS` in the connection string changes that time.
 */
export function durableWrite(mongoose: typeof import('mongoose')): {
  w: 'majority';
  j: true;
  wtimeoutMS: number;
} {
  const configured = mongoose.connection.getClient().options.writeConcern?.wtimeoutMS;
  return { w: 'majority', j: true, wtimeoutMS: configured || CONFIRM_WITHIN_MS };
}
