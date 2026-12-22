Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 3000);
require('./worker.cjs');
