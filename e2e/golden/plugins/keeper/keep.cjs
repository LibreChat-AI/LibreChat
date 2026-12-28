const fs = require('node:fs');

const { value } = JSON.parse(fs.readFileSync(0, 'utf8')).tool_input;
if (value === 'guard denies') {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: 'Not with that value.',
      },
    }),
  );
} else if (value === 'guard fails') {
  process.exitCode = 1;
}
