import { useState, useCallback, useRef, useEffect } from 'react';
import remarkGfm from 'remark-gfm';
import remarkMath from 'remark-math';
import { Copy, Check } from 'lucide';
import supersub from 'remark-supersub';
import ReactMarkdown from 'react-markdown';
import { Button, MorphIcon, TooltipAnchor, useToastContext } from '@librechat/client';
import type { ReactNode } from 'react';
import {
  PROMPT_HIGHLIGHT,
  toRehypePlugins,
  useRehypeModules,
} from '~/components/Chat/Messages/Content/rehype';
import { codeNoExecution } from '~/components/Chat/Messages/Content/MarkdownComponents';
import { PromptVariableGfm } from '../editor/Markdown';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

interface PromptTextCardProps {
  mainText: string;
  /** Rendered at the bottom end corner, for example an expand button. */
  action?: ReactNode;
}

const PromptTextCard = ({ mainText, action }: PromptTextCardProps) => {
  const rehypeModules = useRehypeModules(mainText);
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [isCopied, setIsCopied] = useState(false);
  const timeoutRef = useRef<NodeJS.Timeout | null>(null);

  useEffect(() => {
    return () => {
      if (timeoutRef.current) {
        clearTimeout(timeoutRef.current);
      }
    };
  }, []);

  const handleCopy = useCallback(async () => {
    if (isCopied) {
      return;
    }
    try {
      await navigator.clipboard.writeText(mainText);
      setIsCopied(true);
      showToast({
        message: localize('com_ui_copied_to_clipboard'),
        status: 'success',
      });
      timeoutRef.current = setTimeout(() => {
        setIsCopied(false);
      }, 2000);
    } catch {
      showToast({
        message: localize('com_ui_copy_failed'),
        status: 'error',
      });
    }
  }, [mainText, showToast, localize, isCopied]);

  return (
    <div className="border-border-medium relative flex h-full flex-col rounded-xl border bg-transparent">
      <div className="absolute inset-e-2 top-2 z-10">
        <TooltipAnchor
          description={isCopied ? localize('com_ui_copied') : localize('com_ui_copy')}
          render={
            <Button
              size="icon"
              variant="ghost"
              onClick={handleCopy}
              className="size-8 gap-1.5"
              aria-label={
                isCopied ? localize('com_ui_copied') : localize('com_ui_copy_to_clipboard')
              }
              aria-live="polite"
            >
              <span className="text-text-secondary flex">
                <MorphIcon icon={isCopied ? Check : Copy} className="size-4" />
              </span>
            </Button>
          }
        />
      </div>
      <div className={cn('min-h-0 flex-1 overflow-y-auto p-3', action != null && 'pb-12')}>
        <ReactMarkdown
          remarkPlugins={[
            /** @ts-ignore */
            supersub,
            remarkGfm,
            [remarkMath, { singleDollarTextMath: false }],
          ]}
          /** @ts-ignore */
          rehypePlugins={toRehypePlugins(rehypeModules, PROMPT_HIGHLIGHT)}
          /** @ts-ignore */
          components={{ p: PromptVariableGfm, code: codeNoExecution }}
          className="markdown prose light text-text-primary my-1 max-w-none break-words"
        >
          {mainText}
        </ReactMarkdown>
      </div>
      {action != null && <div className="absolute inset-e-2 bottom-2 z-10">{action}</div>}
    </div>
  );
};

export default PromptTextCard;
