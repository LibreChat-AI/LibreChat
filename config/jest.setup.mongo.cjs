/**
 * Records every in-memory MongoDB server or replica set a test file starts, so
 * `jest.environment.cjs` can stop whatever the file's own cleanup left running,
 * for example when `mongoose.disconnect()` rejected before `stop()` was reached.
 *
 * It also gives a busy machine a minute to start MongoDB instead of ten seconds,
 * and starts a server again on another port if a program took the one it chose.
 *
 * The classes are patched in a module factory, so a test file that never loads
 * `mongodb-memory-server` does not pay for loading it here.
 */
const key = Symbol.for('librechat.test.mongo');
const started = new Set();
globalThis[key] = started;

const LAUNCH_MS = 60_000;
const TRIES = 3;

/** MongoDB prints that the port is in use and exits with 48. Whichever is seen first is reported. */
const portTaken = (error) =>
  /^Port "\d+" already in use$|^Instance closed unexpectedly with code "48"/.test(error?.message);

jest.doMock('mongodb-memory-server-core', () => {
  const actual = jest.requireActual('mongodb-memory-server-core');
  const { MongoInstance } = jest.requireActual('mongodb-memory-server-core/lib/util/MongoInstance');
  const launch = MongoInstance.prototype.start;
  MongoInstance.prototype.start = function () {
    this.instanceOpts.launchTimeout ??= LAUNCH_MS;
    return launch.call(this);
  };
  /** The library stops a replica set member with a `shutdown` sent to its port. A member that never
   * got the port would end the server that has it, so that one is only killed. */
  const { stop } = MongoInstance.prototype;
  MongoInstance.prototype.stop = function () {
    this.isReplSet &&= this.hasInstanceBeenReady;
    return stop.call(this);
  };
  if (process.platform === 'win32') {
    const { prepareCommandArgs } = MongoInstance.prototype;
    MongoInstance.prototype.prepareCommandArgs = function () {
      return prepareCommandArgs.call(this).filter((arg) => arg !== '--nounixsocket');
    };
  }
  /** A replica set starts its members through this too. `same`: the caller wants the port it had. */
  const { start: startServer } = actual.MongoMemoryServer.prototype;
  actual.MongoMemoryServer.prototype.start = async function (same) {
    const fixed = same ?? this.opts.instance?.portGeneration === false;
    for (let tries = 1; ; tries++) {
      try {
        return await startServer.call(this, same);
      } catch (error) {
        if (fixed || tries === TRIES || !portTaken(error)) {
          throw error;
        }
      }
    }
  };
  for (const Server of [actual.MongoMemoryServer, actual.MongoMemoryReplSet]) {
    const { start } = Server.prototype;
    if (start[key]) {
      continue;
    }
    const tracked = function (...args) {
      started.add(this);
      return start.apply(this, args);
    };
    tracked[key] = true;
    Server.prototype.start = tracked;
  }
  return actual;
});
