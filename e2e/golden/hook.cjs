const fs = require('node:fs');

/** An approval hook an admin could configure: it asks about each call and notes who it was built for. */
module.exports =
  ({ file }) =>
  ({ userId, conversationId }) => {
    fs.appendFileSync(file, `${JSON.stringify({ userId, conversationId })}\n`);
    return async () => ({ decision: 'ask' });
  };
