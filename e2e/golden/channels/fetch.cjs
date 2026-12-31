/** Sends what the worker calls at Discord to a stand-in. Loaded before the worker. */
const real = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = String(input?.url ?? input);
  return real(url.replace('https://discord.com', process.env.GOLDEN_DISCORD), init);
};
