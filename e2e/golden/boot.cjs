/**
 * Starts the real server for the golden runs. The only thing set here is where it reads the
 * client build and keeps files: the runs need no client, so CI does not build one.
 */
const fs = require('fs');
const path = require('path');

const paths = require('../../api/config/paths');
if (process.env.GOLDEN_CLIENT !== 'true') {
  paths.dist = path.join(process.env.GOLDEN_HOME, 'dist');
}
/* Images are saved below `publicPath` and read from `imageOutput`, so the two move together. */
const exhibit = path.join(process.env.GOLDEN_HOME, 'exhibit');
// Windows lets every user make a junction, but not a symbolic link. Other systems ignore the type.
fs.symlinkSync(path.join(paths.publicPath, 'exhibit'), exhibit, 'junction');
paths.publicPath = process.env.GOLDEN_HOME;
paths.imageOutput = path.join(process.env.GOLDEN_HOME, 'images');
paths.uploads = path.join(process.env.GOLDEN_HOME, 'uploads');

require('../benchmarks/mongoose-latency-hook.cjs');

/** A run that pauses has more to finish on a busy server; this makes that time visible. */
const drainMs = Number(process.env.GOLDEN_DRAIN_MS);
if (drainMs > 0) {
  const { GenerationJobManager } = require('@librechat/api');
  const drain = GenerationJobManager.markProviderExecutionDrained.bind(GenerationJobManager);
  GenerationJobManager.markProviderExecutionDrained = async (...args) => {
    await new Promise((resolve) => setTimeout(resolve, drainMs));
    return drain(...args);
  };
}

require('../setup/start-server').startServer();
