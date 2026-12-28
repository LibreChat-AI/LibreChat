const fs = require('fs');
const { Connection } = require('mongodb/lib/cmap/connection');

/** MongoDB's code for a command that the login may not send. */
const UNAUTHORIZED = 13;

/**
 * Notes, one per line in `file`, every command that MongoDB refuses this process for want of a
 * right. The app may go on after a refusal, so a run that ends well does not show one.
 */
function noteRefusals(file) {
  const seen = new Set();
  const { command } = Connection.prototype;
  const note = (ns, sent) => {
    const [name] = Object.keys(sent);
    const collection = typeof sent[name] === 'string' ? sent[name] : ns.collection;
    const line = `${name} ${collection}`;
    if (seen.has(line)) return;
    seen.add(line);
    fs.appendFileSync(file, `${line}\n`);
  };
  Connection.prototype.command = async function (ns, sent, ...rest) {
    try {
      return await command.call(this, ns, sent, ...rest);
    } catch (error) {
      if (error?.code === UNAUTHORIZED) note(ns, sent);
      throw error;
    }
  };
}

module.exports = { noteRefusals };
