import { Providers } from '@librechat/agents';
import type { DocumentRecipient } from '../../files/encode/document';
import type { MessagesChoice, MessagesControls } from './request';
import { collectReachableAgents } from '../traversal';

export interface MessageLimits {
  maxTokens: number;
  choice?: MessagesChoice;
  temperature?: number | null;
}
interface WireOptions {
  model?: string | null;
  maxTokens?: number | null;
  maxOutputTokens?: number | null;
  modelKwargs?: Record<string, unknown>;
  invocationKwargs?: Record<string, unknown>;
  useResponsesApi?: boolean | null;
  temperature?: number | null;
}

export function unsupportedMessagesTools(
  controls: MessagesControls,
  recipients: readonly DocumentRecipient[],
  serverToolCount: number,
): string | undefined {
  if (!controls.choice && !controls.failedTools.size && !controls.orderedToolTurn) return;
  const providers = collectReachableAgents(recipients).flatMap((r) =>
    r.provider ? [r.provider] : [],
  );
  if (controls.orderedToolTurn && providers.some((p) => p !== Providers.ANTHROPIC))
    return 'This model cannot replay interleaved assistant text and tool_use blocks.';
  if (controls.failedTools.size && providers.some((p) => p !== Providers.ANTHROPIC))
    return 'This model cannot replay a failed tool_result.';
  const choice = controls.choice;
  if (!choice || (choice.type === 'auto' && !choice.disable_parallel_tool_use)) return;
  if (
    providers.some(
      (p) => p !== Providers.ANTHROPIC && p !== Providers.OPENAI && p !== Providers.AZURE,
    )
  )
    return 'The configured model cannot enforce this tool_choice.';
  if (choice.type === 'any' && serverToolCount > 0)
    return 'A mandatory caller tool requires a named choice when the agent has server tools.';
}

/** Apply the caller's ceiling after the provider/admin shape is known. Never raise a configured lower ceiling. */
export function applyMessageLimits(
  options: WireOptions,
  provider: string,
  request: MessageLimits,
): void {
  const kwargs = { ...options.modelKwargs };
  const choice = request.choice;
  if (choice && (choice.type !== 'auto' || choice.disable_parallel_tool_use)) {
    if (provider === Providers.ANTHROPIC) {
      options.invocationKwargs = { ...options.invocationKwargs, tool_choice: choice };
    } else {
      if (choice.type === 'tool')
        kwargs.tool_choice = options.useResponsesApi
          ? { type: 'function', name: choice.name }
          : { type: 'function', function: { name: choice.name } };
      else kwargs.tool_choice = choice.type === 'any' ? 'required' : choice.type;
      if ('disable_parallel_tool_use' in choice)
        kwargs.parallel_tool_calls = !choice.disable_parallel_tool_use;
      options.modelKwargs = kwargs;
    }
  }
  let cap = request.maxTokens;
  for (const current of [
    options.maxTokens,
    options.maxOutputTokens,
    provider === Providers.ANTHROPIC ? options.invocationKwargs?.max_tokens : undefined,
    kwargs.max_tokens,
    kwargs.max_completion_tokens,
    kwargs.max_output_tokens,
  ]) {
    if (typeof current === 'number' && current > 0) cap = Math.min(cap, current);
  }
  if (request.temperature != null) options.temperature = request.temperature;
  delete kwargs.max_tokens;
  delete kwargs.max_completion_tokens;
  delete kwargs.max_output_tokens;
  if (options.modelKwargs) options.modelKwargs = kwargs;
  if (provider === Providers.ANTHROPIC && options.invocationKwargs) {
    // The native client spreads invocation overrides after its own max_tokens.
    options.invocationKwargs = { ...options.invocationKwargs, max_tokens: cap };
  }
  if (provider === Providers.GOOGLE || provider === Providers.VERTEXAI) {
    options.maxOutputTokens = cap;
  } else if (
    (provider === Providers.OPENAI || provider === Providers.AZURE) &&
    options.useResponsesApi
  ) {
    // Responses uses a distinct output ceiling. Chat Completions selects its field from the model.
    delete options.maxTokens;
    options.modelKwargs = { ...kwargs, max_output_tokens: cap };
  } else {
    options.maxTokens = cap;
  }
}
