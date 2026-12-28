const { onOwnAccessRefused, withOwnAccessCheck } = require('@librechat/api');

/**
 * Does `work` in a channel run that others can read.
 * @template T
 * @param {() => Promise<T>} work
 * @returns {Promise<{ result: T, stopped: boolean }>} What it gave, and whether the run was stopped.
 */
async function inPublicRun(work) {
  let stopped = false;
  const result = await new Promise((resolve, reject) =>
    withOwnAccessCheck({ allow: async () => false }, () => {
      onOwnAccessRefused(() => {
        stopped = true;
      });
      work().then(resolve, reject);
    }),
  );
  return { result, stopped };
}

module.exports = { inPublicRun };
