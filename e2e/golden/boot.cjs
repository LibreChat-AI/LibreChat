/**
 * Starts the real server for the golden runs. The only thing set here is where it reads the
 * client build and writes images: the runs need no client, so CI does not build one.
 */
const path = require('path');

const paths = require('../../api/config/paths');
if (process.env.GOLDEN_CLIENT !== 'true') {
  paths.dist = path.join(process.env.GOLDEN_HOME, 'dist');
}
paths.imageOutput = path.join(process.env.GOLDEN_HOME, 'images');
paths.uploads = path.join(process.env.GOLDEN_HOME, 'uploads');

require('../benchmarks/mongoose-latency-hook.cjs');
require('../setup/start-server').startServer();
