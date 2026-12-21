import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { Logger } from 'winston';
import type { InjectSkillPrimesParams, InjectSkillPrimesResult } from './skills';
import type { RunToolSetConfig } from './tools';
import {
  collectFreshSkillPrimeNames,
  injectSkillPrimes as defaultInjectSkillPrimes,
} from './skills';
import { buildRunToolSet as defaultBuildRunToolSet } from './tools';

type SkillPrimes = Pick<InjectSkillPrimesParams, 'manualSkillPrimes' | 'alwaysApplySkillPrimes'>;
type SkillPrime =
  | NonNullable<SkillPrimes['manualSkillPrimes']>[number]
  | NonNullable<SkillPrimes['alwaysApplySkillPrimes']>[number];

export type TranscriptAgent = RunToolSetConfig & SkillPrimes;

interface Formatted {
  messages: BaseMessage[];
  indexTokenCountMap?: Record<number, number>;
}

export interface FormatTranscriptParams<T extends Formatted> {
  /** The history and the new question, as the caller has them. */
  rows: Iterable<unknown>;
  /** The agent that the turn is for; the skills that the turn adds are its own. */
  primary: TranscriptAgent | null | undefined;
  /** The other agents of the run, by handoff or side by side. */
  others?: Iterable<RunToolSetConfig>;
  /** Tools that the host adds to the run and no agent lists. */
  hostTools?: Iterable<string>;
  /** Who may follow the skills of this turn; decides which folder their instructions name. */
  skillAgents: InjectSkillPrimesParams['agents'];
  /** Off for a turn that answers no question, such as one that only sums up the chat. */
  addSkills?: boolean;
  /** Turns the rows into messages, with what this caller's history needs. */
  format: (known: {
    /** Earlier calls of other tools may not go back as calls. */
    tools: Set<string>;
    /** Skills that the turn adds itself, so an earlier call of one may not add it again. */
    fresh: Set<string>;
  }) => T;
  onSkillPrimed?: InjectSkillPrimesParams['onSkillPrimed'];
  logger?: Pick<Logger, 'warn'>;
  /** Who writes the log line. */
  label: string;
}

export interface FormatTranscriptDeps {
  buildRunToolSet?: typeof defaultBuildRunToolSet;
  injectSkillPrimes?: typeof defaultInjectSkillPrimes;
}

export interface Transcript<T extends Formatted> {
  /** What `format` returned; its messages now hold the skills of this turn too. */
  formatted: T;
  /** The token counts of `formatted.messages`, moved along with them. */
  indexTokenCountMap: T['indexTokenCountMap'] | InjectSkillPrimesResult['indexTokenCountMap'];
  tools: Set<string>;
  fresh: Set<string>;
  /** The skills that this turn adds. */
  skills: SkillPrime[];
  /** Where they were added, when there were any. */
  primed?: InjectSkillPrimesResult;
}

/**
 * Turns the history of a run into the messages its first model call gets, for every entry point:
 * which earlier tool calls may go back, the rows as messages, and the skills of this turn right
 * before the question.
 */
export function formatTranscript<T extends Formatted>(
  {
    rows,
    primary,
    others,
    hostTools,
    skillAgents,
    addSkills = true,
    format,
    onSkillPrimed,
    logger,
    label,
  }: FormatTranscriptParams<T>,
  {
    buildRunToolSet = defaultBuildRunToolSet,
    injectSkillPrimes = defaultInjectSkillPrimes,
  }: FormatTranscriptDeps = {},
): Transcript<T> {
  const tools = buildRunToolSet(primary, others, hostTools, rows);
  const manualSkillPrimes = addSkills ? primary?.manualSkillPrimes : undefined;
  const alwaysApplySkillPrimes = addSkills ? primary?.alwaysApplySkillPrimes : undefined;
  const fresh = collectFreshSkillPrimeNames({ manualSkillPrimes, alwaysApplySkillPrimes });
  const skills = [...(manualSkillPrimes ?? []), ...(alwaysApplySkillPrimes ?? [])];

  const formatted = format({ tools, fresh });
  const { indexTokenCountMap } = formatted;
  if (skills.length === 0) return { formatted, indexTokenCountMap, tools, fresh, skills };

  const primed = injectSkillPrimes({
    onSkillPrimed,
    initialMessages: formatted.messages,
    indexTokenCountMap,
    manualSkillPrimes,
    alwaysApplySkillPrimes,
    agents: skillAgents,
  });
  if (primed.alwaysApplyDropped > 0) {
    logger?.warn(
      `[${label}] Dropped ${primed.alwaysApplyDropped} always-apply prime(s) to stay within MAX_PRIMED_SKILLS_PER_TURN.`,
    );
  }
  return {
    formatted,
    indexTokenCountMap: primed.indexTokenCountMap,
    tools,
    fresh,
    skills,
    primed,
  };
}
