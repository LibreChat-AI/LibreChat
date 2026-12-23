export const IMAGE_GEN_OAI_TOOL = 'image_gen_oai';
export const IMAGE_EDIT_OAI_TOOL = 'image_edit_oai';
export const GEMINI_IMAGE_GEN_TOOL = 'gemini_image_gen';

/**
 * Maps toolkit keys to additional tool names they contain.
 * When a toolkit key appears in an agent's tool list,
 * these extra tools should also be included.
 */
export const toolkitExpansion: {
  readonly image_gen_oai: readonly ['image_edit_oai'];
} = {
  image_gen_oai: ['image_edit_oai'],
} as const satisfies Readonly<Record<string, readonly string[]>>;

/** Reverse mapping: maps child tool names to their parent toolkit key */
export const toolkitParent: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries(toolkitExpansion).flatMap(([parent, children]) =>
    children.map((child) => [child, parent]),
  ),
);

/** Whether the selected tools include OpenAI image editing (directly or via `image_gen_oai`). */
export function hasOpenAIImageEditTool(tools: readonly string[]): boolean {
  return tools.includes(IMAGE_GEN_OAI_TOOL) || tools.includes(IMAGE_EDIT_OAI_TOOL);
}

/** Whether the selected tools consume `tool_resources[EToolResources.image_edit]`. */
export function hasImageEditResourceTool(tools: readonly string[]): boolean {
  return hasOpenAIImageEditTool(tools) || tools.includes(GEMINI_IMAGE_GEN_TOOL);
}

/**
 * Narrows a toolkit factory's output to the tools the agent requested,
 * expanding parent toolkit keys (for example `image_gen_oai` to `image_edit_oai`)
 * and deduplicating by tool name.
 */
export function filterSelectedToolkitTools<T extends { name?: string }>(
  built: readonly T[],
  selectedTools: readonly string[],
): T[] {
  const wanted = new Set(
    selectedTools.flatMap((name) => [
      name,
      ...(toolkitExpansion[name as keyof typeof toolkitExpansion] ?? []),
    ]),
  );
  const seen = new Set<string>();
  const result: T[] = [];
  for (const tool of built) {
    const name = tool?.name;
    if (name == null || !wanted.has(name) || seen.has(name)) {
      continue;
    }
    seen.add(name);
    result.push(tool);
  }
  return result;
}

/**
 * Deduplicates loaded tool instances by name while preserving first-seen order.
 * Entries without a string name are retained as-is.
 */
export function deduplicateToolsByName<T extends { name?: string }>(tools: readonly T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const tool of tools) {
    if (typeof tool?.name === 'string') {
      if (seen.has(tool.name)) {
        continue;
      }
      seen.add(tool.name);
    }
    result.push(tool);
  }
  return result;
}
