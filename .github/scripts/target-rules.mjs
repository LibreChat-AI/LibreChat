/**
 * The rules for workflows that start on `pull_request_target`. That event gives a pull request
 * from a fork a token that can write, so only the workflows in LIMITS may use it, and they run
 * our own code with the permissions, secrets and actions listed here. To change what one of them
 * may do, change this file in the same pull request.
 */
import yaml from 'js-yaml';

const EVENT = 'pull_request_target';
const DISPATCH = "github.event_name == 'workflow_dispatch'";
const LEVELS = { none: 0, read: 1, write: 2 };

/** The most each workflow may ask for: `top` for the file, `jobs` for a job with its own limit. */
const LIMITS = {
  'pr-retarget-dev.yml': {
    top: { contents: 'read', 'pull-requests': 'write' },
    jobs: {},
  },
  'quality-decision.yml': {
    top: { contents: 'read', actions: 'write', 'pull-requests': 'write', statuses: 'write' },
    jobs: {
      resolve: {},
      queue: { contents: 'read', actions: 'read', 'pull-requests': 'read', statuses: 'write' },
    },
  },
};

const ACTIONS = ['actions/checkout@v5', 'actions/setup-node@v5', 'actions/download-artifact@v6'];
const REFS = ['github.workflow_sha', 'github.event.pull_request.base.sha'];
const CHECKOUT_INPUTS = ['ref', 'persist-credentials', 'sparse-checkout'];

/** Strings inside an expression may contain `}}`, so they are read whole. */
const EXPRESSION = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/g;
const STRING = /'[^']*'/g;
const OTHER_SECRET = /\bsecrets\b(?!\.GITHUB_TOKEN(?![\w-]))/i;
const FETCHES_CODE = /\bgit\b|\bgh\s+(?:pr\s+checkout|repo\s+clone)\b/;

const isMap = (value) => value != null && typeof value === 'object' && !Array.isArray(value);

function eventsOf(on) {
  if (isMap(on)) return Object.keys(on);
  return [on ?? []].flat();
}

/** Every expression below a node. An `if` is one with or without `${{ }}`. */
function expressions(node, key) {
  if (typeof node === 'string') {
    return key === 'if' ? [node] : [...node.matchAll(EXPRESSION)].map(([, body]) => body);
  }
  if (node == null || typeof node !== 'object') return [];
  return Object.entries(node).flatMap(([name, value]) => [
    ...expressions(name),
    ...expressions(value, name),
  ]);
}

/** The grants above a limit. Without a map GitHub decides the scopes, so that is always above. */
function excess(granted, limit) {
  if (!isMap(granted)) return ['scopes that are not listed one by one'];
  return Object.entries(granted)
    .filter(([scope, level]) => !(LEVELS[level] <= LEVELS[limit[scope] ?? 'none']))
    .map(([scope, level]) => `${scope}: ${level}`);
}

function permissionProblems(workflow, limits) {
  const problems = excess(workflow.permissions, limits.top).map(
    (grant) =>
      `the workflow may not have more permissions than its limit, and it asks for ${grant}`,
  );
  for (const [id, job] of Object.entries(workflow.jobs)) {
    const own = Object.hasOwn(limits.jobs, id);
    if (!own && !Object.hasOwn(job, 'permissions')) continue;
    const granted = Object.hasOwn(job, 'permissions') ? job.permissions : workflow.permissions;
    for (const grant of excess(granted, own ? limits.jobs[id] : limits.top)) {
      problems.push(
        `job "${id}" may not have more permissions than its limit, and it gets ${grant}`,
      );
    }
  }
  return problems;
}

function checkoutProblems(id, job, inputs) {
  const problems = [];
  const extra = Object.keys(inputs).filter((name) => !CHECKOUT_INPUTS.includes(name));
  if (extra.length > 0) {
    problems.push(
      `a checkout in job "${id}" may set only ${CHECKOUT_INPUTS.join(', ')}, and it sets ${extra.join(', ')}`,
    );
  }
  const name = /^\$\{\{\s*(\S+)\s*\}\}$/.exec(String(inputs.ref ?? ''))?.[1];
  const dispatched = inputs.ref === undefined && job.if === DISPATCH;
  if (!dispatched && !REFS.includes(name)) {
    problems.push(
      `a checkout in job "${id}" must take our own code, with ${REFS.join(' or ')} as its ref`,
    );
  }
  if (inputs['persist-credentials'] !== false) {
    problems.push(`a checkout in job "${id}" must set persist-credentials: false`);
  }
  return problems;
}

function jobProblems(id, job) {
  const steps = job.steps ?? [];
  const problems = [job, ...steps]
    .filter(({ uses }) => uses !== undefined && !ACTIONS.includes(uses))
    .map(({ uses }) => `job "${id}" may use only the listed actions, and it uses ${uses}`);
  if (job.container !== undefined || job.services !== undefined) {
    problems.push(`job "${id}" may use only the listed actions, and it runs a container`);
  }
  for (const { uses, with: inputs } of steps) {
    if (/^actions\/checkout@/i.test(uses)) {
      problems.push(...checkoutProblems(id, job, inputs ?? {}));
    }
  }
  if (steps.some(({ run }) => FETCHES_CODE.test(run))) {
    problems.push(`job "${id}" may fetch code only through actions/checkout, not in a run script`);
  }
  const scripts = [job.defaults?.run?.shell, ...steps.flatMap(({ run, shell }) => [run, shell])];
  if (scripts.some((script) => String(script).includes('${{'))) {
    problems.push(`a run script in job "${id}" must read values from env, not from an expression`);
  }
  return problems;
}

function problemsOf(file, text) {
  let workflow;
  try {
    workflow = yaml.load(text);
  } catch {
    return ['the file must be valid YAML'];
  }
  if (!Object.hasOwn(LIMITS, file)) {
    return eventsOf(workflow?.on).includes(EVENT)
      ? [`only ${Object.keys(LIMITS).join(' and ')} may start on ${EVENT}`]
      : [];
  }
  const problems = permissionProblems(workflow, LIMITS[file]);
  const reads = expressions(workflow).map((body) => body.replace(STRING, "''"));
  const jobs = Object.entries(workflow.jobs);
  if (reads.some((body) => OTHER_SECRET.test(body)) || jobs.some(([, job]) => job.secrets)) {
    problems.push('the workflow may use no secret other than GITHUB_TOKEN');
  }
  if (String(workflow.defaults?.run?.shell).includes('${{')) {
    problems.push('the default shell must not contain an expression');
  }
  return [...problems, ...jobs.flatMap(([id, job]) => jobProblems(id, job))];
}

/** One sentence for each broken rule, for workflow files given as `{ name: text }`. */
export function check(files) {
  return Object.entries(files).flatMap(([file, text]) =>
    problemsOf(file, text).map((problem) => `${file}: ${problem}.`),
  );
}
