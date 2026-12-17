/** Survives a failover and a crash. A connection string cannot weaken it. */
export const DURABLE_WRITE: { w: 'majority'; j: true } = { w: 'majority', j: true };
