/** Loaded into a server on Windows, where every signal kills: `stop` over IPC is its SIGTERM. */
process.on('message', (message) => {
  if (message === 'stop') process.emit('SIGTERM', 'SIGTERM');
});
process.channel?.unref();
