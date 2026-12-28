const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

/** The processes that this one descends from, where `ps` can tell. */
function ancestors() {
  const found = [];
  if (process.platform === 'win32') return found;
  for (let pid = process.ppid; pid > 1; ) {
    found.push(pid);
    pid = Number(execFileSync('ps', ['-o', 'ppid=', '-p', String(pid)], { encoding: 'utf8' }));
  }
  return found;
}

const input = fs.readFileSync(0, 'utf8');
const { prompt } = JSON.parse(input);
const line = JSON.stringify({ input, ancestors: ancestors() });
fs.appendFileSync(path.join(process.env.PLUGIN_DATA, 'read.jsonl'), `${line}\n`);

if (prompt.includes('FORBIDDEN')) {
  process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Not a word about that.' }));
} else if (prompt.includes('NOTED')) {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'UserPromptSubmit',
        additionalContext: 'It ships on Friday.',
      },
    }),
  );
} else if (prompt.includes('BROKEN')) {
  process.exitCode = 1;
}
