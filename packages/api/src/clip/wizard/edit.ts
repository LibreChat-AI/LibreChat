import { clipWizardEditRequestSchema } from 'librechat-data-provider';
import type {
  TClipToolsConfig,
  TClipWizardEditResponse,
  TClipWizardEditTarget,
  TClipWizardStoryboard,
} from 'librechat-data-provider';
import type { ClipWizardDeps, WizardReply, WizardErrorBody } from './types';
import type { LlmParsed } from './llm';
import type { ServerRequest } from '~/types';
import { boardIssues, cleanBoard, isObj } from './board';
import { findWizardModel } from './models';
import { resolveImages } from './effect';
import { editSystem, repairFeedback } from './prompt';
import { extractJson } from './llm';
import { openWizard } from './access';
import { fail } from './types';

/** Scene fields that hold text shown on screen; an «on-screen text» edit may change only these. */
const TEXT_KEYS = [
  'headline',
  'subline',
  'kicker',
  'emphasis',
  'label',
  'caption',
  'title',
  'detail',
  'quote',
  'author',
  'role',
  'text',
  'tagline',
  'action',
  'handle',
  'place',
  'region',
  'verdict',
  'body',
  'bullets',
  'prefix',
  'suffix',
] as const;

const NOT_JSON = 'Answer with one JSON object only, in the format from the instructions.';

const sceneAt = (board: TClipWizardStoryboard, index: number): Record<string, unknown> | null => {
  const scene = Array.isArray(board.scenes) ? board.scenes[index] : undefined;
  return isObj(scene) ? scene : null;
};

/**
 * The storyboard with the model's change applied to the target only. Every other scene and every
 * top-level field is taken from `original`, whatever the model sent back; inside the target scene
 * the narration, on-screen text or type edits keep all other fields of that scene.
 */
export function applyScopedEdit(
  original: TClipWizardStoryboard,
  target: Exclude<TClipWizardEditTarget, { kind: 'storyboard' }>,
  proposed: Record<string, unknown>,
): TClipWizardStoryboard | null {
  const current = sceneAt(original, target.scene);
  if (!current || !Array.isArray(original.scenes)) {
    return null;
  }
  let next: Record<string, unknown>;
  if (target.kind === 'narration') {
    if (typeof proposed.narration !== 'string') {
      return null;
    }
    next = { ...current, narration: proposed.narration };
  } else if (target.kind === 'onScreenText') {
    next = { ...current };
    for (const key of TEXT_KEYS) {
      if (key in proposed) {
        next[key] = proposed[key];
      }
    }
  } else if (target.kind === 'sceneType') {
    if (typeof proposed.type !== 'string') {
      return null;
    }
    next = { ...proposed, ...('narration' in current ? { narration: current.narration } : {}) };
    if (!('narration' in current)) {
      delete next.narration;
    }
  } else {
    next = { ...proposed };
  }
  const scenes: unknown[] = original.scenes.map((scene: unknown, i: number) =>
    i === target.scene ? next : scene,
  );
  return { ...original, scenes };
}

/** Parser for an edit answer; the result is the original storyboard with only the target changed. */
export const editParser =
  (
    config: TClipToolsConfig,
    original: TClipWizardStoryboard,
    target: TClipWizardEditTarget,
    aspectRatio?: string,
  ) =>
  (text: string): LlmParsed<{ reply: string; storyboard: TClipWizardStoryboard }> => {
    const json = extractJson(text);
    if (!isObj(json)) {
      return { ok: false, feedback: NOT_JSON };
    }
    const reply = typeof json.reply === 'string' ? json.reply.trim().slice(0, 2_000) : '';
    let board: TClipWizardStoryboard | null;
    if (target.kind === 'storyboard') {
      board = cleanBoard(json.storyboard, aspectRatio);
    } else {
      board = isObj(json.scene) ? applyScopedEdit(original, target, json.scene) : null;
    }
    if (!board) {
      return { ok: false, feedback: NOT_JSON };
    }
    const issues = boardIssues(board, config);
    return issues.length
      ? { ok: false, feedback: repairFeedback(issues) }
      : { ok: true, value: { reply, storyboard: board } };
  };

/** POST edit: the model changes one part of the storyboard; the server keeps everything else. */
export async function editStoryboard(
  req: ServerRequest,
  deps: ClipWizardDeps,
): Promise<WizardReply<TClipWizardEditResponse | WizardErrorBody>> {
  const gate = await openWizard(req, deps);
  if (!gate.ok) {
    return gate.reply;
  }
  const body = clipWizardEditRequestSchema.safeParse(req.body);
  if (!body.success) {
    return fail('invalid_request');
  }
  const { maxChatChars } = gate.config.wizard.llm;
  const { modelId, target, instruction, storyboard, topic, settings, images } = body.data;
  if (
    instruction.length > maxChatChars ||
    (target.kind !== 'storyboard' && !sceneAt(storyboard, target.scene))
  ) {
    return fail('invalid_request');
  }
  if (!deps.llm) {
    return fail('unavailable');
  }
  const model = findWizardModel(req, gate.config, modelId);
  if (!model) {
    return fail('model_unavailable');
  }
  const resolved = resolveImages(req, gate.config, deps, images);
  if (!resolved.ok) {
    return resolved.reply;
  }
  const { config, allowed } = resolved.value;
  const context = `Current storyboard (data):\n${JSON.stringify(storyboard)}\n\nTopic (data):\n${(topic ?? '').slice(0, maxChatChars)}\n\nTarget (data): ${JSON.stringify(target)}`;
  const result = await deps.llm.run(req, gate.config, model, {
    system: editSystem(config, settings, allowed, target.kind),
    turns: [
      { role: 'user', content: context },
      { role: 'assistant', content: '{"reply":"Ready."}' },
      { role: 'user', content: instruction },
    ],
    parse: editParser(config, storyboard, target, settings.aspectRatio),
  });
  if (!result.ok) {
    return fail(result.code);
  }
  return {
    status: 200,
    body: {
      storyboard: result.value.storyboard,
      reply: result.value.reply,
      credits: result.credits,
    },
  };
}
