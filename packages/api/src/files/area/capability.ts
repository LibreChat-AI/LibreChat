import { AgentCapabilities } from 'librechat-data-provider';
import {
  IMAGE_EDIT_OAI_TOOL,
  GEMINI_IMAGE_GEN_TOOL,
  hasOpenAIImageEditTool,
  toolkitParent,
} from '~/tools/toolkits/mapping';

/** How an image tool takes the selected area: as a mask, or as a second, marked copy. */
export type ImageAreaMode = 'mask' | 'marked' | 'none';

/** What each image tool can take. A tool not named here cannot edit an area. */
const TOOL_AREA: Readonly<Record<string, ImageAreaMode>> = {
  [IMAGE_EDIT_OAI_TOOL]: 'mask',
  [GEMINI_IMAGE_GEN_TOOL]: 'marked',
};

export interface ImageAreaConfig {
  imageEdit?: { area?: 'auto' | 'marked' | 'off' };
  includedTools?: string[];
  filteredTools?: string[];
  endpoints?: { agents?: { capabilities?: string[] } };
}

export function isImageAreaOff(config?: ImageAreaConfig | null): boolean {
  return config?.imageEdit?.area === 'off';
}

export function resolveToolArea(toolName: string, config?: ImageAreaConfig | null): ImageAreaMode {
  const declared = TOOL_AREA[toolName] ?? 'none';
  if (declared === 'none' || isImageAreaOff(config)) {
    return 'none';
  }
  return config?.imageEdit?.area === 'marked' ? 'marked' : declared;
}

/** The area-capable tools an agent's tool list gives a run, by the names the model calls. */
export function imageAreaTools(
  tools: readonly string[] | undefined | null,
  config?: ImageAreaConfig | null,
): string[] {
  const capabilities = config?.endpoints?.agents?.capabilities;
  if (!tools || (capabilities && !capabilities.includes(AgentCapabilities.tools))) {
    return [];
  }
  const included = config?.includedTools ?? [];
  /* The admin lists name toolkits, as tool loading reads them: `image_edit_oai` is `image_gen_oai`. */
  const allowed = tools.filter((tool) => {
    const key = toolkitParent[tool] ?? tool;
    return included.length ? included.includes(key) : !config?.filteredTools?.includes(key);
  });
  const names = [
    ...(hasOpenAIImageEditTool(allowed) ? [IMAGE_EDIT_OAI_TOOL] : []),
    ...(allowed.includes(GEMINI_IMAGE_GEN_TOOL) ? [GEMINI_IMAGE_GEN_TOOL] : []),
  ];
  return names.filter((name) => resolveToolArea(name, config) !== 'none');
}

/** The only thing a client learns: whether this agent can edit a selected area. */
export function supportsImageArea(
  tools: readonly string[] | undefined | null,
  config?: ImageAreaConfig | null,
): boolean {
  return imageAreaTools(tools, config).length > 0;
}
