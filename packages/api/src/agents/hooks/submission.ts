import { logger } from '@librechat/data-schemas';
import { ErrorTypes } from 'librechat-data-provider';
import type { PluginNote } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type {
  PluginAnswer,
  SubmissionHost,
  SubmissionCheck,
  SubmissionPlugins,
  SubmissionVerdict,
  HostedSubmission,
} from './source';
import type { TextContentFragment } from '~/protection/types';
import type { SubmissionRefusal } from './refusal';
import { createConfiguredContentInspector } from '~/protection/runtime';
import { getSafeErrorMetadata } from '~/utils/errors';
import { getMessageFilterPii } from '../policy';
import { getPluginHookSource } from './source';
import { tightenGuardFailure } from './guard';

export type {
  SubmissionHost,
  SubmissionCheck,
  PluginAnswer,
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
): Promise<SubmissionVerdict | undefined> {
  const source = getPluginHookSource();
  const known = nameHooks(source?.submissionPlugins?.());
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
  if (plugins === undefined || (remote ?? here) === undefined) {
    return undefined;
  }
  const signal = AbortSignal.timeout(plugins.limitMs);
  try {
    return await (remote?.({ ...check, hooks: nameHooks(plugins) }, signal) ??
      here?.(check, signal));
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

/**
 * Lets plugins read a message where it comes in, before it is stored, queued or used. Comes after
 * the content rules and moderation. Costs nothing where no plugin reads messages.
 */
export async function admitSubmission(
  { text, ...check }: Omit<SubmissionCheck, 'prompt'> & { text: string },
  config: NoteFilters | undefined,
): Promise<SubmissionAdmission> {
  const verdict = await checkSubmission({ ...check, prompt: text });
  if (verdict === undefined) {
    return { ok: true };
  }
  if (!verdict.ok) {
    return { ok: false, status: 400, body: toRefusal(verdict) };
  }
  return { ok: true, pluginContext: filterPluginNotes(verdict.context, config) };
}
