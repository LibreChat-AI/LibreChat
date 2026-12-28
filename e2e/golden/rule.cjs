/** A hook that an admin could configure: it denies one value, and fails at another. */
module.exports =
  () =>
  () =>
  async ({ toolInput }) => {
    if (toolInput.value === 'hook fails') throw new Error('broken');
    return toolInput.value === 'hook denies' ? { decision: 'deny' } : {};
  };
