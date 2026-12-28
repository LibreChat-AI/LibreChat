const fs = require('node:fs');
const path = require('node:path');

/** Writes down what it is given, and answers by the words of the chat's last message. */
const [, , data, task] = process.argv;
const input = JSON.parse(fs.readFileSync(0, 'utf8'));
const { hook_event_name: event, session_id: session } = input;
const line = JSON.stringify({ input, task, pid: process.pid, folder: process.cwd() });
fs.appendFileSync(path.join(data, 'events.jsonl'), `${line}\n`);

const answer = (value) => process.stdout.write(JSON.stringify(value));
const last = path.join(data, `${session}.txt`);

const handlers = {
  SessionStart: () => answer({ additional_context: 'The house style is short.' }),
  UserPromptSubmit() {
    const { prompt } = input;
    fs.writeFileSync(last, prompt);
    if (prompt.includes('FORBIDDEN'))
      answer({ decision: 'deny', reason: 'Not a word about that.' });
    else if (prompt.includes('NOTED')) answer({ additional_context: 'It ships on Friday.' });
    else if (prompt.includes('BROKEN')) process.exitCode = 1;
  },
  PreToolUse() {
    if (input.tool_input.value === 'danger') answer({ decision: 'deny', reason: 'Not this one.' });
    else answer({ decision: 'allow' });
  },
  PostToolUse: () => answer({ additional_context: 'The result is a week old.' }),
  Stop() {
    const words = fs.readFileSync(last, 'utf8');
    const open = words.includes('UNFINISHED') && !input.continuation_active;
    if (open || words.includes('ENDLESS')) {
      answer({ decision: 'continue', reason: `Do the ${task} first.` });
    }
  },
};
handlers[event]();
