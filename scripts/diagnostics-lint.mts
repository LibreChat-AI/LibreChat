/** Collect the raw counts before applying any file's recorded allowance. */
import { ESLint } from 'eslint';
import { writeFileSync } from 'node:fs';
import { isDesignRule } from './diagnostics.mts';

const [output, ...files] = process.argv.slice(2);
const eslint = new ESLint({
  overrideConfigFile: 'eslint.config.mjs',
  errorOnUnmatchedPattern: false,
  warnIgnored: false,
  ruleFilter: ({ ruleId }) => isDesignRule(ruleId),
});

writeFileSync(output, JSON.stringify(await eslint.lintFiles(files)));
