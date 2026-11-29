import { clipWizardDraftRequestSchema, clipWizardChatRequestSchema } from 'librechat-data-provider';
import type {
  TClipToolsConfig,
  TClipWizardChatResponse,
  TClipWizardDraftRequest,
  TClipWizardDraftResponse,
} from 'librechat-data-provider';
import type { ClipWizardDeps, WizardReply, WizardErrorBody } from './types';
import type { ServerRequest } from '~/types';
import { chatSystem, draftSystem, draftUser, scriptSystem, scriptUser } from './prompt';
import { boardNarration, chatParser, draftParser, scriptDraftParser } from './board';
import { planScript, scriptKept, scriptOutputTokens } from './script';
import { findWizardModel } from './models';
import { resolveImages } from './effect';
import { openWizard } from './access';
import { fail } from './types';

/** POST draft: the model writes a storyboard from the topic and settings. */
export async function draftStoryboard(
  req: ServerRequest,
  deps: ClipWizardDeps,
): Promise<WizardReply<TClipWizardDraftResponse | WizardErrorBody>> {
  const gate = await openWizard(req, deps);
  if (!gate.ok) {
    return gate.reply;
  }
  const body = clipWizardDraftRequestSchema.safeParse(req.body);
  if (!body.success) {
    return fail('invalid_request');
  }
  const scriptMode = body.data.mode === 'script';
  const { maxChatChars, maxScriptChars } = gate.config.wizard.llm;
  if (body.data.topic.length > (scriptMode ? maxScriptChars : maxChatChars)) {
    // A long text in the topic tab is not cut: the user is told to use «my text» instead
    return fail(scriptMode ? 'invalid_request' : 'topic_too_long');
  }
  return runDraft(req, deps, gate.config, body.data);
}

/** What a draft is made from: the user's request, or one part of a saved project. */
export type DraftInput = Pick<
  TClipWizardDraftRequest,
  'topic' | 'mode' | 'part' | 'modelId' | 'images'
> & { settings: TClipWizardDraftRequest['settings'] };

/** Writes one storyboard with the model; shared by the draft endpoint and project parts. */
export async function runDraft(
  req: ServerRequest,
  deps: ClipWizardDeps,
  wizardConfig: TClipToolsConfig,
  input: DraftInput,
): Promise<WizardReply<TClipWizardDraftResponse | WizardErrorBody>> {
  const scriptMode = input.mode === 'script';
  const plan = scriptMode ? planScript(input.topic, wizardConfig.maxDurationSec, input.part) : null;
  if (plan && !plan.ok) {
    return plan.reason === 'too_long'
      ? {
          ...fail('script_too_long'),
          body: { error: { code: 'script_too_long' }, script: plan.limits },
        }
      : fail('invalid_request');
  }
  if (!scriptMode && input.part != null) {
    return fail('invalid_request');
  }
  if (!deps.llm) {
    return fail('unavailable');
  }
  const { topic, settings, modelId, images } = input;
  const model = findWizardModel(req, wizardConfig, modelId);
  if (!model) {
    return fail('model_unavailable');
  }
  const resolved = resolveImages(req, wizardConfig, deps, images);
  if (!resolved.ok) {
    return resolved.reply;
  }
  const { config, allowed } = resolved.value;
  const result = await deps.llm.run(
    req,
    wizardConfig,
    model,
    plan?.ok
      ? {
          system: scriptSystem(
            config,
            { ...settings, targetDurationSec: plan.estimatedSec },
            allowed,
          ),
          turns: [{ role: 'user', content: scriptUser(plan.text, plan.part) }],
          parse: scriptDraftParser(config, plan.text, settings.aspectRatio),
          maxOutputTokens: scriptOutputTokens(
            plan.text,
            wizardConfig.wizard.llm.maxOutputTokens,
            wizardConfig.wizard.llm.scriptMaxOutputTokens,
          ),
        }
      : {
          system: draftSystem(config, settings, allowed),
          turns: [{ role: 'user', content: draftUser(topic) }],
          parse: draftParser(config, settings.aspectRatio),
        },
  );
  if (!result.ok) {
    return fail(result.code);
  }
  return {
    status: 200,
    body: {
      storyboard: result.value,
      credits: result.credits,
      ...(plan?.ok
        ? {
            script: {
              keptPercent: Math.round(scriptKept(plan.text, boardNarration(result.value)) * 100),
              estimatedSec: plan.estimatedSec,
              ...(plan.part ? { part: plan.part } : {}),
            },
          }
        : {}),
    },
  };
}

/** POST chat: the model answers about the storyboard and may return an edited one. */
export async function chatStoryboard(
  req: ServerRequest,
  deps: ClipWizardDeps,
): Promise<WizardReply<TClipWizardChatResponse | WizardErrorBody>> {
  const gate = await openWizard(req, deps);
  if (!gate.ok) {
    return gate.reply;
  }
  const body = clipWizardChatRequestSchema.safeParse(req.body);
  if (!body.success) {
    return fail('invalid_request');
  }
  const { llm: settingsLlm } = gate.config.wizard;
  const { modelId, storyboard, topic, settings, images } = body.data;
  const history = body.data.messages
    .slice(-settingsLlm.chatHistoryTurns)
    .filter(
      (message, index, all) =>
        message.role === 'user' || all.slice(0, index).some((m) => m.role === 'user'),
    );
  const last = history[history.length - 1];
  if (
    !last ||
    last.role !== 'user' ||
    history.some((message) => message.content.length > settingsLlm.maxChatChars)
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
  const context = `Current storyboard (data):\n${JSON.stringify(storyboard)}\n\nTopic (data):\n${(topic ?? '').slice(0, settingsLlm.maxChatChars)}`;
  const result = await deps.llm.run(req, gate.config, model, {
    system: chatSystem(config, settings, allowed),
    turns: [
      { role: 'user', content: context },
      { role: 'assistant', content: '{"reply":"Ready."}' },
      ...history,
    ],
    parse: chatParser(config, settings.aspectRatio),
  });
  if (!result.ok) {
    return fail(result.code);
  }
  return {
    status: 200,
    body: {
      reply: result.value.reply,
      storyboard: result.value.storyboard,
      credits: result.credits,
    },
  };
}
