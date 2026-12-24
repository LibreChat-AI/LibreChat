import type { Model } from 'mongoose';

/**
 * The schema defaults that a write leaves out. Mongoose adds them when an upsert inserts a row;
 * a write that fills a row reserved beforehand is an update, so it has to bring them itself.
 * A path the write touches with any operator, whole or in part, keeps what the write says.
 */
export function missingDefaults<T>(
  model: Model<T>,
  operation: Record<string, unknown>,
): Record<string, unknown> {
  const touched = Object.values(operation).flatMap((fields) => Object.keys(fields ?? {}));
  const blank = new model();
  const defaults: Record<string, unknown> = {};
  model.schema.eachPath((path) => {
    if (path === '_id' || !blank.$isDefault(path)) return;
    const value: unknown = blank.get(path, null, { getters: false });
    if (value === undefined) return;
    const written = touched.some(
      (key) => key === path || key.startsWith(`${path}.`) || path.startsWith(`${key}.`),
    );
    if (!written) defaults[path] = value;
  });
  return defaults;
}
