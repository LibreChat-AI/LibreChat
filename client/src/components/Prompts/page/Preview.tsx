import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import supersub from 'remark-supersub';
import { ScrollText } from 'lucide-react';
import ReactMarkdown from 'react-markdown';
import { EmptyState } from '@librechat/client';
import type { PluggableList } from 'unified';
import {
  DETECT_HIGHLIGHT,
  toRehypePlugins,
  useRehypeModules,
} from '~/components/Chat/Messages/Content/rehype';
import { codeNoExecution } from '~/components/Chat/Messages/Content/MarkdownComponents';
import { PromptVariableGfm } from '~/components/Prompts/editor/Markdown';
import { useLocalize } from '~/hooks';

/** The prompt as it reads once rendered, with each variable picked out. */
export default function Preview({ content }: { content: string }) {
  const localize = useLocalize();
  const rehypePlugins: PluggableList = toRehypePlugins(
    useRehypeModules(content, true),
    DETECT_HIGHLIGHT,
  );
  if (content.trim() === '') {
    return <EmptyState icon={ScrollText} title={localize('com_ui_prompt_text_empty')} />;
  }
  return (
    <ReactMarkdown
      remarkPlugins={[
        /** @ts-ignore */
        supersub,
        remarkGfm,
        [remarkMath, { singleDollarTextMath: false }],
      ]}
      /** @ts-ignore */
      rehypePlugins={rehypePlugins}
      /** @ts-ignore */
      components={{ p: PromptVariableGfm, code: codeNoExecution }}
      className="markdown prose light text-text-primary w-full max-w-none break-words"
    >
      {content}
    </ReactMarkdown>
  );
}
