/**
 * ESM-only packages (`@ariakit/*` split packages, `react-vtree`, `react-merge-refs`) declare
 * only an `import` export condition, which jest's CJS resolver can't match. Resolve those with
 * the `import` condition; babel (see transformIgnorePatterns) transpiles them to CJS.
 */
const ESM_ONLY_PACKAGES =
  /^(?:@ariakit\/(react-components|react-utils|react-store|components|store|utils)|react-vtree|react-merge-refs)(\/|$)/;

module.exports = (request, options) => {
  if (ESM_ONLY_PACKAGES.test(request)) {
    return options.defaultResolver(request, {
      ...options,
      conditions: [...(options.conditions ?? []), 'import'],
    });
  }
  return options.defaultResolver(request, options);
};
