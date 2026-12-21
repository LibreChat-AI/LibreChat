import type { IndexOptions, Schema } from 'mongoose';

type Keys = Record<string, 1 | -1>;

/**
 * Declares an index in both key orders. Tenant first serves tenant-scoped queries with an equality
 * seek; tenant last serves unscoped ones (single-tenant deployments run without a tenant
 * predicate), which could not use the tenant-first index at all. A unique index stays unique per
 * tenant because `tenantId` is a key of both.
 */
export function tenantIndex(schema: Schema, keys: Keys, options?: IndexOptions): void {
  const { tenantId: _tenantId, ...rest } = keys;
  schema.index(keys, options ?? {});
  schema.index({ ...rest, tenantId: 1 }, options ?? {});
}
