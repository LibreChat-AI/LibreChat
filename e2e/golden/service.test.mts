/** The cases of `program.test.mts`, with the same recording, while the program service runs them. */
process.env.GOLDEN_SERVICE = 'true';
await import('./program.test.mts');
