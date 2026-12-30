import { logger } from '@librechat/data-schemas';
import { ErrorTypes, DEFAULT_PLUGIN_GUARD_FAILURE } from 'librechat-data-provider';
import type { PluginNote } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  PluginAnswer,
  MessageReaders,
  SubmissionHost,
  SubmissionCheck,
  SubmissionPlugins,
  SubmissionVerdict,
  HostedSubmission,
} from './source';
import type { TextContentFragment } from '~/protection/types';
import type { SubmissionRefusal } from './refusal';
import { createConfiguredContentInspector } from '~/protection/runtime';
import { mergeQuotedTextForCount } from '~/utils/quotes';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getMessageReaders } from '../host/context';
import { getMessageFilterPii } from '../policy';
import { getPluginHookSource } from './source';
import { tightenGuardFailure } from './guard';

export type {
  SubmissionHost,
  SubmissionCheck,
  PluginAnswer,
  MessageReaders,
  SubmissionVerdict,
  SubmissionChecker,
  SubmissionPlugins,
} from './source';

/** A refusal wins, then the strictest failure. Among equals the plugin that loaded first. */
export function judgeSubmission(
  answers: readonly PluginAnswer[],
  {
    canAsk,
    sendUnchecked = false,
    onGuardFailure,
  }: Pick<SubmissionCheck, 'canAsk' | 'sendUnchecked'> & Partial<SubmissionPlugins>,
): SubmissionVerdict {
  for (const { plugin, refusal } of answers) {
    if (refusal !== undefined) {
      return { ok: false, code: 'prompt_refused', plugin, reason: refusal };
    }
  }
  const failed = answers.flatMap(({ plugin, failures }) =>
    failures.map(({ demand, slow }) => ({
      slow,
      plugin,
      rule: tightenGuardFailure(onGuardFailure, demand),
    })),
  );
  const denied = failed.find(({ rule }) => rule === 'deny');
  const asks = failed.find(({ rule }) => rule === 'ask');
  const stopped = denied ?? (canAsk && sendUnchecked ? undefined : asks);
  if (stopped !== undefined) {
    return {
      ok: false,
      code: 'prompt_check_failed',
      plugin: stopped.plugin,
      canSend: denied === undefined && canAsk,
      ...(stopped.slow === true && { slow: true }),
    };
  }
  if (asks !== undefined) {
    logger.warn(`[pluginHooks] A person sent a message that "${asks.plugin}" could not check`);
  }
  return {
    ok: true,
    context: answers.flatMap(({ plugin, notes }) => notes.map((text) => ({ plugin, text }))),
  };
}

/** One name for each hook that reads messages. */
const nameHooks = (plugins: SubmissionPlugins | undefined): string[] =>
  (plugins?.unanswered ?? []).flatMap(({ plugin, failures }) => failures.map(() => plugin)).sort();

/** What a process that hands a run over says about its hooks. Nothing where it has none. */
export function listMessageReaders(): MessageReaders | undefined {
  const plugins = getPluginHookSource()?.submissionPlugins?.();
  const hooks = (plugins?.unanswered ?? []).flatMap(({ plugin, failures }) =>
    failures.map(({ demand }) => ({ plugin, ...(demand && { demand }) })),
  );
  if (hooks.length === 0) {
    return undefined;
  }
  const { onGuardFailure } = plugins ?? {};
  return { hooks, ...(onGuardFailure && { onGuardFailure }) };
}

/**
 * What it means for a message that this process lacks hooks which the one that took it expects, as
 * during an update. `undefined` when it has them all, or may go on without.
 */
function judgeMissing(
  check: SubmissionCheck,
  plugins: SubmissionPlugins | undefined,
): SubmissionVerdict | undefined {
  const readers = getMessageReaders();
  if (readers === undefined) {
    return undefined;
  }
  const known = nameHooks(plugins);
  /** Nothing tells which hook of a plugin is missing, so the strictest rule of them all counts. */
  const missing = [...new Set(readers.hooks.map(({ plugin }) => plugin))].flatMap(
    (plugin): PluginAnswer[] => {
      const failures = readers.hooks.filter((hook) => hook.plugin === plugin);
      const here = known.filter((name) => name === plugin);
      return here.length < failures.length ? [{ plugin, failures, notes: [] }] : [];
    },
  );
  if (missing.length === 0) {
    return undefined;
  }
  logger.warn('[pluginHooks] This process lacks plugins that read messages', {
    plugins: missing.map(({ plugin }) => plugin),
  });
  const { onGuardFailure } = readers;
  const verdict = judgeSubmission(missing, { ...check, onGuardFailure });
  return verdict.ok ? undefined : verdict;
}

let remote: SubmissionHost | undefined;

/** Has messages checked in another process from now on, or in this one again. */
export function setSubmissionHost(next: SubmissionHost | undefined): void {
  remote = next;
}

/**
 * For the agent host, which other processes ask. `undefined` when it does not have the hooks that
 * the other process expects, as during an update: then nobody has read the message.
 */
export async function checkSubmissionHere(
  { hooks, ...check }: HostedSubmission,
  signal: AbortSignal,
  onGuardFailure?: string,
): Promise<SubmissionVerdict | undefined> {
  const source = getPluginHookSource();
  const plugins = source?.submissionPlugins?.();
  if (
    onGuardFailure !== undefined &&
    onGuardFailure !== (plugins?.onGuardFailure ?? DEFAULT_PLUGIN_GUARD_FAILURE)
  ) {
    return undefined;
  }
  const known = nameHooks(plugins);
  const expected = [...hooks].sort();
  if (known.length !== expected.length || known.some((name, i) => name !== expected[i])) {
    return undefined;
  }
  return source?.checkSubmission?.(check, signal);
}

async function checkSubmission(check: SubmissionCheck): Promise<SubmissionVerdict | undefined> {
  const source = getPluginHookSource();
  const plugins = source?.submissionPlugins?.();
  const here = source?.checkSubmission;
  const missing = judgeMissing(check, plugins);
  if (missing !== undefined) {
    return missing;
  }
  if (plugins === undefined || (remote ?? here) === undefined) {
    return undefined;
  }
  const signal = AbortSignal.timeout(plugins.limitMs);
  try {
    return await (remote?.(
      { ...check, hooks: nameHooks(plugins) },
      signal,
      plugins.onGuardFailure,
    ) ?? here?.(check, signal));
  } catch (error) {
    logger.error('[pluginHooks] A message could not be checked', getSafeErrorMetadata(error));
    return judgeSubmission(plugins.unanswered, { ...check, ...plugins });
  }
}

export type NoteFilters = Pick<AppConfig, 'filters' | 'messageFilter'>;

const NOTE_FRAGMENT: Omit<Extract<TextContentFragment, { source: 'message' }>, 'text'> = {
  id: 'message.pluginContext',
  path: '/pluginContext',
  source: 'message',
  field: 'text',
  format: 'plain',
  treatment: 'inspect_only',
  provenance: 'user',
};

/** Text of plugins, without what the rules for messages would block. */
export function filterPluginNotes(
  notes: readonly PluginNote[] | null | undefined,
  config: NoteFilters | undefined,
): PluginNote[] {
  if (!notes?.length) {
    return [];
  }
  const inspector = createConfiguredContentInspector({
    filters: config?.filters,
    legacyPii: getMessageFilterPii(config),
  });
  if (inspector == null) {
    return [...notes];
  }
  return notes.filter(({ plugin, text }) => {
    const finding = inspector.inspect([{ ...NOTE_FRAGMENT, text }]);
    if (finding != null) {
      logger.warn(`[pluginHooks] Text that "${plugin}" added was left out by the content rules`);
    }
    return finding == null;
  });
}

export type SubmissionAdmission =
  /** No `pluginContext`: no plugin was there to read the message. */
  { ok: true; pluginContext?: PluginNote[] } | { ok: false; status: 400; body: SubmissionRefusal };

function toRefusal(verdict: Extract<SubmissionVerdict, { ok: false }>): SubmissionRefusal {
  const { plugin } = verdict;
  if (verdict.code === 'prompt_refused') {
    const { reason } = verdict;
    const said = reason ? `: ${reason}` : '.';
    return {
      plugin,
      code: ErrorTypes.PLUGIN_REFUSED,
      message: `The plugin "${plugin}" refused this message${said}`,
      ...(reason && { reason }),
    };
  }
  return {
    plugin,
    code: ErrorTypes.PLUGIN_CHECK_FAILED,
    message: `The plugin "${plugin}" could not check this message, so it was not sent.`,
    canSend: verdict.canSend,
    ...(verdict.slow === true && { slow: true }),
  };
}

/** A person's message. `quotes` as they came or are stored, `undefined` where there are none. */
type Submitted = Omit<SubmissionCheck, 'prompt'> & { text: string; quotes: unknown };

/**
 * Lets plugins read a message where it comes in, before it is stored, queued or used. They get the
 * quotes in front of the text, as the model does. Comes after the content rules and moderation.
 * Costs nothing where no plugin reads messages.
 */
export async function admitSubmission(
  { text, quotes, ...check }: Submitted,
  config: NoteFilters | undefined,
): Promise<SubmissionAdmission> {
  const verdict = await checkSubmission({
    ...check,
    prompt: mergeQuotedTextForCount(text, quotes, true),
  });
  if (verdict === undefined) {
    return { ok: true };
  }
  if (!verdict.ok) {
    return { ok: false, status: 400, body: toRefusal(verdict) };
  }
  return { ok: true, pluginContext: filterPluginNotes(verdict.context, config) };
}
