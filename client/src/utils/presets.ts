import type { TPreset, TPresetUpdate, TPlugin } from 'librechat-data-provider';
import cleanupPreset from './cleanupPreset';

/**
 * Editable preset fields parsed across endpoint schemas. Keeping this explicit
 * prevents server-managed metadata (`_id`, `user`, `defaultPreset`, `order`,
 * `isArchived`, `tags`, `tools`, etc.) from being unset when omitted from a
 * cleaned preset.
 */
const CLEARABLE_PRESET_FIELDS: ReadonlyArray<keyof TPreset> = [
  'endpointType',
  'model',
  'modelLabel',
  'chatGptLabel',
  'promptPrefix',
  'system',
  'context',
  'instructions',
  'additional_instructions',
  'temperature',
  'top_p',
  'topP',
  'topK',
  'presence_penalty',
  'frequency_penalty',
  'max_tokens',
  'maxOutputTokens',
  'maxTokens',
  'maxContextTokens',
  'fileTokenLimit',
  'stop',
  'examples',
  'region',
  'imageDetail',
  'resendFiles',
  'artifacts',
  'stream',
  'promptCache',
  'promptCacheTtl',
  'thinking',
  'thinkingBudget',
  'thinkingLevel',
  'effort',
  'thinkingDisplay',
  'reasoning_effort',
  'reasoning_summary',
  'reasoning_mode',
  'reasoning_context',
  'verbosity',
  'useResponsesApi',
  'web_search',
  'url_context',
  'code_execution',
  'disableStreaming',
  'agent_id',
  'additionalModelRequestFields',
  'iconURL',
  'greeting',
  'spec',
];

export function buildPresetUpdate({
  preset,
  previous,
  previousKeys,
  defaultParamsEndpoint,
}: {
  preset: Partial<TPreset> & { presetOverride?: Partial<TPreset> };
  previous?: Partial<TPreset> | null;
  previousKeys?: ReadonlySet<string>;
  defaultParamsEndpoint?: string | null;
}): TPresetUpdate {
  const cleaned = cleanupPreset({ preset, defaultParamsEndpoint });
  const payload: Record<string, unknown> = { ...cleaned };

  for (const key of CLEARABLE_PRESET_FIELDS) {
    if (payload[key] === '') {
      delete payload[key];
    }

    const isCleared = payload[key] === undefined;
    const wasSet =
      (previous != null && previous[key] !== undefined && previous[key] !== null) ||
      (previousKeys != null && previousKeys.has(key));

    if (isCleared && wasSet) {
      payload[key] = null;
    }
  }

  return payload as TPresetUpdate;
}

export const getPresetTitle = (preset: TPreset, mention?: boolean, modelDisplayName?: string) => {
  const { title: presetTitle, model, tools, promptPrefix, modelLabel } = preset;
  const modelInfo = modelDisplayName ?? model ?? '';
  let title = '';
  let label = '';

  if (modelLabel) {
    label = modelLabel;
  }

  if (
    label &&
    presetTitle != null &&
    presetTitle &&
    label.toLowerCase().includes(presetTitle.toLowerCase())
  ) {
    title = label + ': ';
    label = '';
  } else if (presetTitle != null && presetTitle && presetTitle.trim() !== 'New Chat') {
    title = presetTitle + ': ';
  }

  if (mention === true) {
    return `${modelInfo}${label ? ` | ${label}` : ''}${
      promptPrefix != null && promptPrefix ? ` | ${promptPrefix}` : ''
    }${
      tools
        ? ` | ${tools
            .map((tool: TPlugin | string) => {
              if (typeof tool === 'string') {
                return tool;
              }
              return tool.pluginKey;
            })
            .join(', ')}`
        : ''
    }`;
  }

  return `${title}${modelInfo}${label ? ` (${label})` : ''}`.trim();
};

/** Remove unavailable tools from the preset */
export const removeUnavailableTools = (
  preset: TPreset,
  availableTools: Record<string, TPlugin | undefined>,
) => {
  const newPreset = { ...preset };

  if (newPreset.tools && newPreset.tools.length > 0) {
    newPreset.tools = newPreset.tools
      .filter((tool) => {
        let pluginKey: string;
        if (typeof tool === 'string') {
          pluginKey = tool;
        } else {
          ({ pluginKey } = tool);
        }

        return !!availableTools[pluginKey];
      })
      .map((tool) => {
        if (typeof tool === 'string') {
          return tool;
        }
        return tool.pluginKey;
      });
  }

  return newPreset;
};
