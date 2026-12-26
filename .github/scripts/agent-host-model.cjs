/* A model behind OpenAI's protocol that gives one answer. Runs inside the run process's container. */
const { createServer } = require('node:http');

const chunk = (delta, finish_reason = null) =>
  `data: ${JSON.stringify({
    id: 'chatcmpl-smoke',
    object: 'chat.completion.chunk',
    created: 1,
    model: 'smoke',
    choices: [{ index: 0, delta, finish_reason }],
  })}\n\n`;

createServer((req, res) => {
  req.resume();
  res.writeHead(200, { 'Content-Type': 'text/event-stream' });
  res.write(chunk({ role: 'assistant', content: 'pong from the run process' }));
  res.end(`${chunk({}, 'stop')}data: [DONE]\n\n`);
}).listen(9000, '127.0.0.1');
