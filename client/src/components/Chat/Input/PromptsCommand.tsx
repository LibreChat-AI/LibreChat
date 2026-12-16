import { useState, useEffect, useMemo, memo, useCallback } from 'react';
import { Sheet, Mail, Video } from 'lucide-react';
import { useToastContext } from '@librechat/client';
import { useSetRecoilState, useRecoilValue } from 'recoil';
import { PromptsPopover } from '@librechat/chat/components';
import type { TPromptGroup } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import type { PromptOption } from '~/common';
import { detectVariables, isExternalPromptGroup, getPromptResolveErrorMessage } from '~/utils';
import { activateCatalog, useLocalize, usePromptContentResolver } from '~/hooks';
import useChatScopedRequest from '~/hooks/Prompts/useChatScopedRequest';
import { useRecordPromptUsage } from '~/data-provider';
import { VariableDialog } from '~/components/Prompts';
import { usePromptGroupsContext } from '~/Providers';
import store from '~/store';

/** Integration commands offered in the `/` popover, ahead of the user's prompts. The command
 *  token stays outside the localized text, so it reads the same in every language. */
const INTEGRATION_COMMANDS = [
  {
    id: 'sheets-integration',
    type: 'integration',
    value: 'sheets',
    command: '/sheets',
    labelKey: 'com_ui_integration_sheets_command',
    descriptionKey: 'com_ui_integration_sheets_command_description',
    icon: <Sheet className="h-5 w-5" />,
  },
  {
    id: 'gmail-integration',
    type: 'integration',
    value: 'gmail',
    command: '/gmail',
    labelKey: 'com_ui_integration_gmail_command',
    descriptionKey: 'com_ui_integration_gmail_command_description',
    icon: <Mail className="h-5 w-5" />,
  },
  {
    id: 'youtube-integration',
    type: 'integration',
    value: 'youtube',
    command: '/youtube',
    labelKey: 'com_ui_integration_youtube_command',
    descriptionKey: 'com_ui_integration_youtube_command_description',
    icon: <Video className="h-5 w-5" />,
  },
] satisfies Array<
  Omit<PromptOption, 'label' | 'description'> & {
    command: string;
    labelKey: TranslationKeys;
    descriptionKey: TranslationKeys;
  }
>;

/** The text each integration command leaves in the composer, ready for the user's query. */
const INTEGRATION_PREFIXES: Record<string, string> = {
  'sheets-integration': '/sheets ',
  'gmail-integration': '/gmail ',
  'youtube-integration': '/youtube ',
};

const PopoverContainer = memo(
  ({
    index,
    children,
    isVariableDialogOpen,
    variableGroup,
    variableText,
    setVariableDialogOpen,
    textAreaRef,
  }: {
    index: number;
    children: React.ReactNode;
    isVariableDialogOpen: boolean;
    variableGroup: TPromptGroup | null;
    variableText: string | undefined;
    setVariableDialogOpen: (isOpen: boolean) => void;
    textAreaRef: React.MutableRefObject<HTMLTextAreaElement | null>;
  }) => {
    const showPromptsPopover = useRecoilValue(store.showPromptsPopoverFamily(index));
    return (
      <>
        {showPromptsPopover ? children : null}
        <VariableDialog
          open={isVariableDialogOpen}
          onClose={() => {
            setVariableDialogOpen(false);
            requestAnimationFrame(() => {
              textAreaRef.current?.focus();
            });
          }}
          group={variableGroup}
          promptText={variableText}
        />
      </>
    );
  },
);

function PromptsCommand({
  index,
  textAreaRef,
  submitPrompt,
  showIntegrations = false,
}: {
  index: number;
  textAreaRef: React.MutableRefObject<HTMLTextAreaElement | null>;
  submitPrompt: (textPrompt: string) => void;
  /** Lists the `/gmail`, `/sheets` and `/youtube` commands; only a composer whose chat runs
   *  them offers them. */
  showIntegrations?: boolean;
}) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const { mutate: recordUsage } = useRecordPromptUsage();
  const resolvePromptContent = usePromptContentResolver();
  const promptGroupsContext = usePromptGroupsContext();
  const { allPromptGroups, hasAccess, requestAllPromptGroups } = promptGroupsContext ?? {};
  const { data, isLoading } = allPromptGroups ?? {};
  const showPromptsPopover = useRecoilValue(store.showPromptsPopoverFamily(index));

  const [isVariableDialogOpen, setVariableDialogOpen] = useState(false);
  const [variableGroup, setVariableGroup] = useState<TPromptGroup | null>(null);
  const [variableText, setVariableText] = useState<string | undefined>(undefined);
  const setShowPromptsPopover = useSetRecoilState(store.showPromptsPopoverFamily(index));

  /** A resolve that was started for one chat must not land on another; see
   *  `useChatScopedRequest` for the three cancellation keys. On cancel, a
   *  variable dialog opened from the stale read closes rather than
   *  surviving into the chat the user moved to. */
  const { begin, isCurrent, isMounted } = useChatScopedRequest(index, () => {
    setVariableDialogOpen(false);
  });

  const prompts = useMemo(() => data?.promptGroups, [data]);
  const promptsMap = useMemo(() => data?.promptsMap, [data]);

  /** The integration commands sit ahead of the user's prompts, where the composer offers them. */
  const integrationCommands = useMemo(
    () =>
      INTEGRATION_COMMANDS.map(
        ({ command, labelKey, descriptionKey, ...option }): PromptOption => ({
          ...option,
          label: `${command} - ${localize(labelKey)}`,
          description: localize(descriptionKey),
        }),
      ),
    [localize],
  );
  const promptOptions = useMemo(
    () => (showIntegrations ? [...integrationCommands, ...(prompts ?? [])] : (prompts ?? [])),
    [prompts, showIntegrations, integrationCommands],
  );

  const handleSelect = useCallback(
    async (mention: PromptOption, e?: React.KeyboardEvent<HTMLInputElement>) => {
      /** An integration command inserts its prefix and lets the user type the query. */
      const integrationPrefix = INTEGRATION_PREFIXES[mention.id];
      if (integrationPrefix != null) {
        if (e && e.key === 'Tab') {
          e.preventDefault();
        }
        if (textAreaRef.current) {
          textAreaRef.current.value = integrationPrefix;
          textAreaRef.current.focus();
          // Trigger change event so form updates
          textAreaRef.current.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return;
      }
      const group = promptsMap?.[mention.id];
      if (!group) {
        return;
      }

      const isLangfuse = isExternalPromptGroup(group);
      /** Native resolution is synchronous, so the dialog-vs-submit split is already
       *  known here; a Langfuse group's content (and so its variables) is unknown
       *  until it resolves, so Tab's default focus move is held off either way. */
      const hasKnownVariables =
        !isLangfuse && detectVariables(group.productionPrompt?.prompt ?? '');
      if (e && e.key === 'Tab' && (isLangfuse || hasKnownVariables)) {
        e.preventDefault();
      }

      /** Supersedes a resolve still pending for a prior selection: `begin`
       *  bumps the token, so that request's own guard above now discards it
       *  instead of this one waiting behind it. */
      const token = begin();
      if (isLangfuse) {
        showToast({ status: 'info', message: localize('com_ui_prompt_resolving') });
      }
      try {
        const text = await resolvePromptContent(group);
        /** The popover may have unmounted, or the active conversation may
         *  have changed, while the Langfuse resolve was in flight; a stale
         *  continuation must not submit, stage, or record for a chat the
         *  user left. */
        if (!isMounted() || !isCurrent(token)) {
          return;
        }
        if (!text?.trim()) {
          textAreaRef.current?.focus();
          return;
        }
        if (detectVariables(text)) {
          setVariableGroup(group);
          setVariableText(text);
          setVariableDialogOpen(true);
          return;
        }
        submitPrompt(text);
        if (group._id) {
          recordUsage(group._id);
        }
        textAreaRef.current?.focus();
      } catch (error) {
        if (isMounted() && isCurrent(token)) {
          showToast({ status: 'error', message: getPromptResolveErrorMessage(error, localize) });
          textAreaRef.current?.focus();
        }
      }
    },
    [
      textAreaRef,
      promptsMap,
      submitPrompt,
      recordUsage,
      resolvePromptContent,
      showToast,
      localize,
      begin,
      isCurrent,
      isMounted,
    ],
  );

  const handleOpenChange = useCallback((open: boolean) => {
    if (!open) {
      return;
    }
    /** Opening the picker before background warmup starts the fetch now */
    activateCatalog('prompts');
    setVariableGroup(null);
    setVariableText(undefined);
  }, []);

  /** The full prompt list is fetched on first popover open, not at app startup */
  useEffect(() => {
    if (showPromptsPopover) {
      requestAllPromptGroups?.();
    }
  }, [showPromptsPopover, requestAllPromptGroups]);

  if (!hasAccess) {
    return null;
  }

  return (
    <PopoverContainer
      index={index}
      isVariableDialogOpen={isVariableDialogOpen}
      variableGroup={variableGroup}
      variableText={variableText}
      setVariableDialogOpen={setVariableDialogOpen}
      textAreaRef={textAreaRef}
    >
      <PromptsPopover
        textAreaRef={textAreaRef}
        placeholder={localize('com_ui_command_usage_placeholder')}
        prompts={promptOptions}
        isLoading={isLoading === true}
        onOpenChange={handleOpenChange}
        onSelectPrompt={handleSelect}
        onClose={() => setShowPromptsPopover(false)}
      />
    </PopoverContainer>
  );
}

export default memo(PromptsCommand);
