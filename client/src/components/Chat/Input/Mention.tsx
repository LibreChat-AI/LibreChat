import { memo, useMemo, useRef } from 'react';
import { matchSorter } from 'match-sorter';
import { useRecoilValue, useSetRecoilState } from 'recoil';
import { MentionPopover } from '@librechat/chat/components';
import { EModelEndpoint, getEndpointField } from 'librechat-data-provider';
import type { ChatMentionSource } from '@librechat/chat/host';
import type { RecoilState } from 'recoil';
import type { SwitchOption } from '~/hooks/Input/useMentions';
import type { ConvoGenerator } from '~/common';
import useSelectMention, { mentionEndpoint } from '~/hooks/Input/useSelectMention';
import { useComposerPreferences } from '~/Providers/ComposerPreferencesContext';
import { getConvoSwitchLogic, getModelLabel, switchesInPlace } from '~/utils';
import { useGetConversation, useLocalize, TranslationKeys } from '~/hooks';
import useMentions from '~/hooks/Input/useMentions';

type MentionProps = {
  index: number;
  popoverAtom: RecoilState<boolean>;
  newConversation: ConvoGenerator;
  textAreaRef: React.MutableRefObject<HTMLTextAreaElement | null>;
  commandChar?: string;
  mode?: 'mention' | 'add-convo';
  placeholder?: TranslationKeys;
  /**
   * Offers only the choices that change the pane's conversation in place, for a pane that
   * cannot start another one: a conversation open beside the chat.
   */
  inPlace?: boolean;
};

const searched = { keys: ['label', 'value'] };

function MentionContent({
  index,
  popoverAtom,
  newConversation,
  textAreaRef,
  commandChar,
  mode,
  placeholder = 'com_ui_mention',
  inPlace = false,
}: MentionProps) {
  const localize = useLocalize();
  const getConversation = useGetConversation(index);
  /** The reader's preference as the chat view handed it down, for the list and the pick alike. */
  const { modularChat } = useComposerPreferences();
  const setShowPopover = useSetRecoilState(popoverAtom);
  const {
    icon,
    options,
    presets,
    isLoading,
    modelSpecs,
    agentsList,
    modelsConfig,
    endpointsConfig,
  } = useMentions();
  const { onSelectMention } = useSelectMention({
    presets,
    modelSpecs,
    modularChat,
    endpointsConfig,
    getConversation,
    newConversation,
  });

  /** Decided by the rule the selection itself follows, so what is offered is what is done. */
  const offered = useMemo(() => {
    if (!inPlace) {
      return options;
    }
    const conversation = getConversation();
    return options.filter((option) => {
      const newEndpoint = mentionEndpoint(option, { presets, modelSpecs });
      return (
        newEndpoint != null &&
        newEndpoint !== '' &&
        switchesInPlace(
          getConvoSwitchLogic({ newEndpoint, modularChat, conversation, endpointsConfig }),
        )
      );
    });
  }, [inPlace, options, presets, modelSpecs, modularChat, endpointsConfig, getConversation]);

  const select = useRef(onSelectMention);
  select.current = onSelectMention;

  /** Everything that switches the chat is one source, so one ranking covers it all. */
  const { sources, resolve } = useMemo(() => {
    const over = (id: string, listed: SwitchOption[]): ChatMentionSource<SwitchOption> => ({
      id,
      icon,
      limit: Infinity,
      search: (query) => (query ? matchSorter(listed, query, searched) : listed),
      pick: (option) => {
        if (option.type !== 'endpoint') {
          select.current?.(option);
          return;
        }
        return { open: behind(option.value) };
      },
    });
    /** What an endpoint leads to: its agents, or its models. */
    const behind = (endpoint: string) => {
      if (endpoint === EModelEndpoint.agents) {
        return over(endpoint, agentsList ?? []);
      }
      const modelLabels = getEndpointField(endpointsConfig, endpoint, 'modelLabels');
      const models = (modelsConfig?.[endpoint] ?? []).map((model) => ({
        id: model,
        value: model,
        label: getModelLabel(modelLabels, model) ?? model,
        endpoint,
        type: 'model',
      }));
      return over(endpoint, models);
    };
    return {
      sources: [over('switch', offered)],
      resolve: (id: string) =>
        offered.some((option) => option.type === 'endpoint' && option.value === id)
          ? behind(id)
          : undefined,
    };
  }, [icon, offered, agentsList, modelsConfig, endpointsConfig]);

  return (
    <MentionPopover
      textAreaRef={textAreaRef}
      commandChar={commandChar}
      mode={mode}
      placeholder={localize(placeholder)}
      sources={sources}
      resolve={resolve}
      isLoading={isLoading}
      onClose={() => setShowPopover(false)}
    />
  );
}

const MentionPopoverContainer = memo(function MentionPopoverContainer({
  popoverAtom,
  ...rest
}: MentionProps) {
  const show = useRecoilValue(popoverAtom);
  if (!show) {
    return null;
  }
  return <MentionContent popoverAtom={popoverAtom} {...rest} />;
});

export default MentionPopoverContainer;
