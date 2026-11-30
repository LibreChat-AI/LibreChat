import { useId, useRef, useState } from 'react';
import { Link } from 'react-router-dom';
import { Lock, Maximize2, ExternalLink } from 'lucide-react';
import { Alert, Button, Label, TooltipAnchor } from '@librechat/client';
import type {
  TPromptGroup,
  PromptSelection,
  TResolvedPromptResponse,
} from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';
import {
  isExternalPromptGroup,
  PromptContentBlockedError,
  PromptRevisionNotFoundError,
} from '~/utils';
import PromptResolvedBody from '~/components/Prompts/display/PromptResolvedBody';
import PreviewPrompt from '~/components/Prompts/dialogs/PreviewPrompt';
import { useLocalize, usePromptContent } from '~/hooks';

/** Four lines of prompt text, plus the card's padding and the band the expand button sits in. */
const slotHeightClass = 'h-44';
const frameClass = 'border-border-medium h-full rounded-xl border';

/** Link problems that replace the whole Preview section, label included. */
const warningCopy: Partial<Record<TranslationKeys, TranslationKeys>> = {
  com_agents_instructions_prompt_preview_langfuse_disabled:
    'com_agents_instructions_prompt_source_disabled',
  com_agents_instructions_prompt_preview_not_found:
    'com_agents_instructions_prompt_preview_not_found',
  com_agents_instructions_prompt_preview_version_missing:
    'com_agents_instructions_prompt_preview_version_missing',
};

const loadingReasons: ReadonlySet<TranslationKeys> = new Set<TranslationKeys>([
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

/** Text of the selected revision as a raw template, with copy and an expand to the dialog. */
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
  const triggerRef = useRef<HTMLButtonElement>(null);
  const { text, isLoading, error, refetch } = usePromptContent(group, { selection });
  // Retrying cannot bring back a deleted revision or unblock a blocked one.
  const canRetry = !(
    error instanceof PromptRevisionNotFoundError || error instanceof PromptContentBlockedError
  );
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

  const isPending = isLoading || Boolean(error);
  const body = (
    <PromptResolvedBody
      mainText={text}
      isLoading={isLoading}
      error={error}
      onRetry={canRetry ? refetch : undefined}
      loadingLabel={isExternalPromptGroup(group) ? undefined : localize('com_ui_loading')}
      action={expand}
    />
  );

  // The card shows the expand button only with the text; while loading or after an error it
  // sits in the frame's corner, so focus can always return to it when the dialog closes.
  return (
    <>
      {isPending ? (
        <div className={`${frameClass} relative`}>
          {body}
          <div className="absolute inset-e-2 bottom-2 z-10">{expand}</div>
        </div>
      ) : (
        body
      )}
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
            triggerRef.current?.focus({ preventScroll: true });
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
    </>
  );
}

/** The Preview slot under the Version field. Its state comes from `getPreviewDisabledReason`. */
export default function Preview({ reason, group, selection, versionLabel }: PreviewProps) {
  const localize = useLocalize();
  const labelId = useId();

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

  let content: ReactNode;
  if (reason != null && loadingReasons.has(reason)) {
    content = (
      <div className={frameClass}>
        <PromptResolvedBody
          mainText=""
          isLoading={true}
          error={undefined}
          loadingLabel={localize('com_ui_loading')}
        />
      </div>
    );
  } else if (reason != null || group == null) {
    content = (
      <div className="border-border-medium bg-surface-secondary text-text-secondary flex h-full items-center justify-center rounded-xl border border-dashed px-3 text-center text-sm">
        {localize(reason ?? 'com_agents_instructions_prompt_preview_no_group')}
      </div>
    );
  } else {
    content = <PreviewText group={group} selection={selection} versionLabel={versionLabel} />;
  }

  return (
    <div className="flex min-w-0 flex-col">
      <Label id={labelId} variant="section" className="mb-1 block">
        {localize('com_ui_preview')}
      </Label>
      <div role="group" aria-labelledby={labelId} className={slotHeightClass}>
        {content}
      </div>
    </div>
  );
}
