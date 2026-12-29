/**
 * Starts the real server for the golden runs. The only thing set here is where it reads the
 * client build and keeps files: the runs need no client, so CI does not build one.
 */
const fs = require('fs');
const path = require('path');

/* As `agent-host.js` does first of all: importing the app's packages reads the `.env` here. */
const isHost = process.env.GOLDEN_ENTRY === 'agent-host';
if (isHost) require('@librechat/api/credentials').reserveWebSecrets();

const paths = require('../../api/config/paths');
if (process.env.GOLDEN_CLIENT !== 'true') {
  paths.dist = path.join(process.env.GOLDEN_HOME, 'dist');
}
/* Keep test output out of the checkout: images go to `imageOutput`, other files to `publicPath`. */
const exhibit = path.join(process.env.GOLDEN_HOME, 'exhibit');
/* A junction needs no special rights on Windows; other systems ignore the type. */
if (!fs.existsSync(exhibit))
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

/** Holds every run just before it starts, once the file is there, and counts them in it. */
if (process.env.GOLDEN_HOLDS === 'true') {
  const { GenerationJobManager } = require('@librechat/api');
  const hold = path.join(process.env.GOLDEN_HOME, 'hold');
  for (const name of ['beginProviderExecution', 'beginFencedChatProvider']) {
    const start = GenerationJobManager[name].bind(GenerationJobManager);
    GenerationJobManager[name] = async (...args) => {
      if (!fs.existsSync(hold)) return start(...args);
      fs.appendFileSync(hold, '.');
      return new Promise(() => {});
    };
  }
}

/**
 * With a process of its own, what a run told before a browser joined it reaches that browser as one
 * summary, so its form depends on timing. Here a followed run tells nothing until it is joined.
 */
const provider = process.env.GOLDEN_JOINS;
if (provider) {
  const { GenerationJobManager } = require('@librechat/api');
  const wrap = (name, around) => {
    const call = GenerationJobManager[name].bind(GenerationJobManager);
    GenerationJobManager[name] = (...args) => around(() => call(...args), ...args);
  };
  if (isHost) {
    const runs = new Map();
    wrap('emitChunk', (emit, conversation, _event, options) => {
      const run = `${conversation} ${options?.expectedCreatedAt}`;
      if (!runs.has(run)) runs.set(run, fetch(`${provider}/followed`));
      return runs.get(run).then(emit);
    });
  } else {
    for (const name of ['subscribe', 'subscribeWithResume']) {
      wrap(name, async (join) => {
        const joined = await join();
        await fetch(`${provider}/joined`);
        return joined;
      });
    }
  }
}

/** What a server under load may do at any time: it lets go of the parts of a run that goes on. */
if (process.env.GOLDEN_FORGETS === 'true') {
  const { deref } = WeakRef.prototype;
  WeakRef.prototype.deref = function () {
    const held = deref.call(this);
    /* The running answer itself, and the graph that wrote it. */
    const isLost = Array.isArray(held) || typeof held?.getContentParts === 'function';
    return isLost ? undefined : held;
  };
}

/** The process of another release: the version of every hand-over is one it does not know. */
if (process.env.GOLDEN_OUTDATED === 'true') {
  const api = require('@librechat/api');
  const { createRunIntake } = api;
  api.createRunIntake = (dependencies) => {
    const intake = createRunIntake(dependencies);
    return (protocol) => {
      const receive = intake(protocol);
      return (req, res, next) => {
        req.body.version = 1000;
        return receive(req, res, next);
      };
    };
  };
}

if (isHost) {
  require('./reads.cjs').noteMissing(path.join(process.cwd(), 'missing'));
  require('./refusals.cjs').noteRefusals(path.join(process.cwd(), 'refused'));
  require('../../api/server/agent-host');
} else {
  /* What the login of the process that executes runs may do, for `server.mts` to create it. */
  const { createRunPrivileges } = require('@librechat/api');
  const rights = JSON.stringify(createRunPrivileges('golden'));
  fs.writeFileSync(path.join(process.env.GOLDEN_HOME, 'rights.json'), rights);
  require('../setup/start-server').startServer();
}
