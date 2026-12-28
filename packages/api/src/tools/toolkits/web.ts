import { Tools, replaceSpecialVars } from 'librechat-data-provider';
import type { PromptCacheConfig } from '~/agents/promptCache';
import type { PromptClock } from '~/agents/contextUpdates';
import { getPromptTime, isDatedByConversation } from '~/agents/promptCache';

/** Builds the web search tool context with citation format instructions. */
export function buildWebSearchContext(date?: string): string {
  const recency = date
    ? `Current Date: ${date}`
    : 'Use the conversation date/time from the dynamic runtime context when recency matters.';
  return `# \`${Tools.web_search}\`:
Use this tool when the user's request calls for it, whether directly, indirectly, or implicitly, or when answering requires information that is current, real-time, or otherwise beyond your own knowledge; for questions you can answer reliably on your own, respond directly without searching. When searching, execute immediately without preface, then provide a brief summary addressing the query directly, then structure your response with clear Markdown formatting (## headers, lists, tables). Cite sources properly, tailor tone to query type, and provide comprehensive details.

${recency}

**CITATION FORMAT - UNICODE ESCAPE SEQUENCES ONLY:**
Use these EXACT escape sequences (copy verbatim): \\ue202 (before each anchor), \\ue200 (group start), \\ue201 (group end), \\ue203 (highlight start), \\ue204 (highlight end)

Anchor pattern: \\ue202turn{N}{type}{index} where N=turn number, type=search|news|image|ref, index=0,1,2...

**Examples (copy these exactly):**
- Single: "Statement.\\ue202turn0search0"
- Multiple: "Statement.\\ue202turn0search0\\ue202turn0news1"
- Group: "Statement. \\ue200\\ue202turn0search0\\ue202turn0news1\\ue201"
- Highlight: "\\ue203Cited text.\\ue204\\ue202turn0search0"
- Image: "See photo\\ue202turn0image0."

**CRITICAL:** Output escape sequences EXACTLY as shown. Do NOT substitute with † or other symbols. Place anchors AFTER punctuation. Cite every non-obvious fact/quote. NEVER use markdown links, [1], footnotes, or HTML tags.`.trim();
}

/** Builds dynamic web search context anchored to the conversation start. */
export function buildWebSearchDynamicContext(now?: string | number | Date): string {
  return `# \`${Tools.web_search}\` Runtime Context
Conversation Date & Time: ${replaceSpecialVars({ text: '{{iso_datetime}}', now })}`.trim();
}

/** Only stableContext can replay the anchored clock and announce day changes in history.
 * Otherwise the SDK can move runtime context next to the newest user message each turn. */
export function setWebSearchContext(
  req: (PromptClock & { config?: PromptCacheConfig }) | undefined,
  toolContextMap: Record<string, string>,
  dynamicToolContextMap: Record<string, string>,
): void {
  const now = getPromptTime(req?.config, req);
  if (isDatedByConversation(req?.config, req)) {
    toolContextMap[Tools.web_search] = buildWebSearchContext();
    dynamicToolContextMap[Tools.web_search] = buildWebSearchDynamicContext(now);
    return;
  }
  const date = replaceSpecialVars({ text: '{{current_date}}', now, timezone: req?.body?.timezone });
  toolContextMap[Tools.web_search] = buildWebSearchContext(date);
}
