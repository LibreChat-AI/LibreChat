/** A hook that an admin could configure: it denies one value or command, and fails at another. */
module.exports =
  () =>
  () =>
  async ({ toolInput }) => {
    const said = toolInput.value ?? toolInput.command;
    if (said === 'hook fails') throw new Error('broken');
    return said === 'hook denies' ? { decision: 'deny' } : {};
  };
