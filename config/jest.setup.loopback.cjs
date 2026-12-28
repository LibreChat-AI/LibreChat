/**
 * macOS only: a test server that asks for any free port gets one that is free on 127.0.0.1 too.
 *
 * `request(app)` of supertest opens a port on all addresses and then calls it on 127.0.0.1. macOS
 * may pick a port that another program already holds on 127.0.0.1 alone, and that program answers
 * instead of the test's server. Linux never picks such a port.
 *
 * So the picked port is tried on 127.0.0.1 as well, and another one is picked where that fails. The
 * server is open on all addresses, as without this file. Once it is, macOS gives its port to nobody
 * who asks for any free one.
 *
 * This happens where Node opens the port, because supertest reads the port as soon as `listen(0)`
 * returns. A server that names its host or its port is left alone.
 */
const net = require('net');

const key = Symbol.for('librechat.test.loopback');
const TRIES = 20;
const { _listen2: open } = net.Server.prototype;

function isFreeOnLoopback(port) {
  const handle = net._createServerHandle('127.0.0.1', port, 4);
  if (typeof handle === 'number') return false;
  /** A port in use is not reported before the handle is asked for its name. */
  const isFree = handle.getsockname({}) === 0;
  handle.close();
  return isFree;
}

/** Nothing where none is found: then Node opens the port as it does without this file. */
function pickPort() {
  for (let i = 0; i < TRIES; i++) {
    const handle = net._createServerHandle(null, 0);
    if (typeof handle === 'number') return null;
    const name = {};
    handle.getsockname(name);
    if (isFreeOnLoopback(name.port)) return handle;
    handle.close();
  }
  return null;
}

/** Node's own modules are shared by all test files of a worker. */
if (process.platform === 'darwin' && !open[key]) {
  const openFree = function (address, port, type, backlog, fd, flags) {
    if (address == null && port === 0 && !(fd >= 0) && !this._handle) {
      this._handle = pickPort();
    }
    return open.call(this, address, port, type, backlog, fd, flags);
  };
  openFree[key] = true;
  net.Server.prototype._listen2 = openFree;
}
