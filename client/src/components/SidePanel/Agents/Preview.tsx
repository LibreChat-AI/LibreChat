import { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, Maximize2, ExternalLink } from 'lucide-react';
import { Alert, Button, TooltipAnchor, labelVariants } from '@librechat/client';
import type {
  TPromptGroup,
  PromptSelection,
  TResolvedPromptResponse,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  isExternalPromptGroup,
  isFinalPromptContentError,
  getPromptResolveErrorMessage,
} from '~/utils';
import PromptResolvedBody from '~/components/Prompts/display/PromptResolvedBody';
import PreviewPrompt from '~/components/Prompts/dialogs/PreviewPrompt';
import { useLocalize, usePromptContent } from '~/hooks';
import { cn } from '~/utils';

/** Four lines of prompt text, plus the card's padding and the band the expand button sits in. */
const slotHeightClass = 'h-44';
const frameClass = 'border-border-medium h-full rounded-xl border';
const emptyClass =
  'border-border-medium bg-surface-secondary text-text-secondary flex h-full items-center justify-center rounded-xl border border-dashed px-3 text-center text-sm';

/** Link problems that replace the whole Preview section, label included. */
const warningCopy: Partial<Record<TranslationKeys, TranslationKeys>> = {
  com_agents_instructions_prompt_preview_langfuse_disabled:
    'com_agents_instructions_prompt_source_disabled',
  com_agents_instructions_prompt_preview_not_found:
    'com_agents_instructions_prompt_preview_not_found',
  com_agents_instructions_prompt_preview_version_missing:
    'com_agents_instructions_prompt_preview_version_missing',
};

/**
 * Left to infer as `Set<TranslationKeys>`. Annotated `ReadonlySet<TranslationKeys>`, `tsc`
 * relates the two sets member by member, matches the key union against itself (several
 * thousand keys squared) and dies with `RangeError: Map maximum size exceeded`.
 */
const loadingReasons = new Set<TranslationKeys>([
  'com_ui_loading',
  'com_agents_instructions_prompt_preview_loading',
]);

interface PreviewProps {
  /** From `getPreviewDisabledReason`; `null` shows the prompt text. */
  reason: TranslationKeys | null;
  group: TPromptGroup | undefined;
  selection?: PromptSelection;
  /** The Version field's label for the selection, shown in the dialog header. */
  versionLabel: string;
}

/** The labelled, fixed-height Preview section. */
function Section({ children }: { children: ReactNode }) {
  const localize = useLocalize();
  const labelId = useId();
  return (
    <div className="flex min-w-0 flex-col">
      <span id={labelId} className={cn(labelVariants({ variant: 'section' }), 'mb-1 block')}>
        {localize('com_ui_preview')}
      </span>
      <div role="group" aria-labelledby={labelId} className={slotHeightClass}>
        {children}
      </div>
    </div>
  );
}

/** A spinner in the card frame; `label` omitted shows the Langfuse resolving copy. */
function LoadingFrame({ label }: { label?: string }) {
  return (
    <div className={frameClass}>
      <PromptResolvedBody mainText="" isLoading={true} error={undefined} loadingLabel={label} />
    </div>
  );
}

/**
 * Text of the selected revision as a raw template. Copy and expand show only with the text;
 * while it loads the section shows a spinner, a failure Retry can fix shows Retry, and a
 * failure it cannot fix replaces the section with a warning.
 */
function PreviewText({
  group,
  selection,
  versionLabel,
}: {
  group: TPromptGroup;
  selection?: PromptSelection;
  versionLabel: string;
}) {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { text, isLoading, error, refetch } = usePromptContent(group, { selection });
  const label = localize('com_agents_instructions_prompt_preview');

  const getVersionLabel = (resolved: TResolvedPromptResponse | undefined) => {
    if (selection != null && selection.type !== 'production') {
      return versionLabel;
    }
    // Langfuse Production resolves live, so its version is known only after the read.
    if (resolved?.source === 'langfuse') {
      return localize('com_agents_instructions_prompt_production_version', {
        0: String(resolved.version),
      });
    }
    // Native Production reaches here only when the version list marks no revision as Production.
    return localize('com_ui_production');
  };

  const expand = (
    <TooltipAnchor
      description={label}
      side="top"
      render={
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="icon"
          className="size-8"
          aria-label={label}
          aria-haspopup="dialog"
          onClick={() => setOpen(true)}
        >
          <Maximize2 className="text-text-secondary size-4" aria-hidden="true" />
        </Button>
      }
    />
  );

  let content: ReactNode;
  if (isLoading) {
    content = (
      <Section>
        <LoadingFrame
          label={isExternalPromptGroup(group) ? undefined : localize('com_ui_loading')}
        />
      </Section>
    );
  } else if (error != null && isFinalPromptContentError(error)) {
    content = (
      <Alert variant="warning" role="note">
        {getPromptResolveErrorMessage(error, localize)}
      </Alert>
    );
  } else if (error != null) {
    content = (
      <Section>
        <div className={frameClass}>
          <PromptResolvedBody
            mainText=""
            isLoading={false}
            error={error}
            onRetry={refetch}
            quietError
          />
        </div>
      </Section>
    );
  } else {
    content = (
      <Section>
        <PromptResolvedBody mainText={text} isLoading={false} error={undefined} action={expand} />
      </Section>
    );
  }

  return (
    // Takes focus when the dialog closes after its own reload removed the expand button.
    <div ref={rootRef} tabIndex={-1} className="outline-hidden">
      {content}
      <PreviewPrompt
        group={group}
        open={open}
        onOpenChange={setOpen}
        selection={selection}
        showActions={false}
        substituteVariables={false}
        getVersionLabel={getVersionLabel}
        onCloseAutoFocus={() => {
          requestAnimationFrame(() => {
            (triggerRef.current ?? rootRef.current)?.focus({ preventScroll: true });
          });
        }}
        headerLinks={
          <Link
            to={`/prompts/${encodeURIComponent(group._id ?? '')}`}
            target="_blank"
            rel="noopener noreferrer"
            aria-label={localize('com_agents_instructions_prompt_open')}
            className="text-link hover:text-link-hover inline-flex items-center gap-1 hover:underline"
          >
            <ExternalLink className="size-3.5" aria-hidden="true" />
            {localize('com_ui_prompts')}
          </Link>
        }
      />
    </div>
  );
}

/** The Preview slot under the Version field. Its state comes from `getPreviewDisabledReason`. */
export default function Preview({ reason, group, selection, versionLabel }: PreviewProps) {
  const localize = useLocalize();

  if (reason === 'com_agents_instructions_prompt_preview_restricted') {
    return (
      <Alert variant="neutral" role="note" icon={<Lock className="size-4" />}>
        <p className="font-medium">{localize('com_agents_instructions_prompt_restricted_title')}</p>
        <p>{localize('com_agents_instructions_prompt_restricted_description')}</p>
      </Alert>
    );
  }
  const warning = reason != null ? warningCopy[reason] : undefined;
  if (warning != null) {
    return (
      <Alert variant="warning" role="note">
        {localize(warning)}
      </Alert>
    );
  }
  if (reason != null && loadingReasons.has(reason)) {
    return (
      <Section>
        <LoadingFrame label={localize('com_ui_loading')} />
      </Section>
    );
  }
  if (reason != null || group == null) {
    return (
      <Section>
        <div className={emptyClass}>
          {localize(reason ?? 'com_agents_instructions_prompt_preview_no_group')}
        </div>
      </Section>
    );
  }
  return <PreviewText group={group} selection={selection} versionLabel={versionLabel} />;
}
