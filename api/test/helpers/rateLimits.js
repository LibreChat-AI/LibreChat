const fs = require('fs');
const os = require('os');
const path = require('path');
const { Constants, rateLimitSchema } = require('librechat-data-provider');

/** The object or number a field holds, without its `optional` and `default` wrappers. */
const unwrap = (schema) => (typeof schema.unwrap === 'function' ? unwrap(schema.unwrap()) : schema);

/**
 * Every key of `rateLimits` with a number of its own in every field, far from any default, so that
 * a number seen in a running limiter names the field it came from. A key added to the schema is
 * included without a change here.
 */
function createRateLimits() {
  let next = 1001;
  const rateLimits = {};
  for (const [key, schema] of Object.entries(rateLimitSchema.shape)) {
    rateLimits[key] = {};
    for (const field of Object.keys(unwrap(schema).shape)) {
      rateLimits[key][field] = next++;
    }
  }
  return rateLimitSchema.parse(rateLimits);
}

/** Writes a `librechat.yaml` (JSON is YAML) into a directory of its own and points the app at it. */
function writeConfig(config) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'librechat-rate-limits-'));
  const file = path.join(dir, 'librechat.yaml');
  fs.writeFileSync(file, JSON.stringify({ version: Constants.CONFIG_VERSION, ...config }));
  process.env.CONFIG_PATH = file;
  return () => {
    delete process.env.CONFIG_PATH;
    fs.rmSync(dir, { recursive: true, force: true });
  };
}

/** The limits and windows (in minutes) of the limiters that were built, as a request meets them. */
async function readLimits(limiters, config) {
  const req = { config, user: { id: 'user' }, headers: {}, body: {} };
  const values = new Set();
  for (const { limit, max, windowMs } of limiters) {
    const value = limit ?? max;
    values.add(typeof value === 'function' ? await value(req, {}) : Number(value));
    values.add(windowMs / 60_000);
  }
  return values;
}

/** Fields of one key whose number no limiter works with. */
const ignored = (settings, values) =>
  Object.keys(settings).filter((field) => !values.has(settings[field]));

module.exports = { createRateLimits, writeConfig, readLimits, ignored };
