import React, { memo, useId, useLayoutEffect, useState } from 'react';
import { GitFork } from 'lucide-react';
import * as Ariakit from '@ariakit/react';
import { ForkOptions } from 'librechat-data-provider';
import {
  Radio,
  Label,
  Button,
  Switch,
  Checkbox,
  useLocalize,
  InfoHoverCard,
  useToastContext,
} from '@librechat/client';
import type { TForkConvoRequest } from 'librechat-data-provider';
import type { TranslationKeys } from '@librechat/client';
import type { NamedExoticComponent } from 'react';
import { useMessagesHost } from '../../react/messages/host';
import ActionButton from './ActionButton';
import Flyout from './Flyout';

interface CompactCheckboxProps {
  id: string;
  checked: boolean;
  onToggle: (checked: boolean) => void;
  label: string;
}

const CompactCheckbox: React.FC<CompactCheckboxProps> = ({ id, checked, onToggle, label }) => (
  <div className="relative flex items-center gap-2">
    <Checkbox
      id={id}
      checked={checked}
      onCheckedChange={(value) => onToggle(value === true)}
      variant="fade"
      aria-label={label}
    />
    <Label
      htmlFor={id}
      variant="option"
      className="w-auto cursor-pointer text-sm break-normal select-none"
    >
      {label}
    </Label>
  </div>
);

/**
 * Gives the first focus to the panel it is in. The fork panel has no menu items, and without a
 * first item Ariakit can pick the first button, whose info box opens on focus and covers the options.
 */
function PanelFocus() {
  const panel = Ariakit.useMenuContext();
  const target = Ariakit.useStoreState(panel, 'initialFocus');
  useLayoutEffect(() => {
    if (target !== 'container') {
      panel?.setInitialFocus('container');
    }
  }, [panel, target]);
  return null;
}

type ForkProps = {
  messageId: string;
  conversationId: string | null;
  forkingSupported?: boolean;
  /** Read when a fork starts: the split target must be the tail at click time. */
  getLatestMessageId?: () => string | undefined;
  isLast?: boolean;
};

/** Whether a failed fork was refused by the rate limiter, however the transport reports it. */
function isRateLimited(error: unknown): boolean {
  if (typeof error !== 'object' || error == null) {
    return false;
  }
  const { status, statusCode, response } = error as {
    status?: number;
    statusCode?: number;
    response?: { status?: number };
  };
  return response?.status === 429 || status === 429 || statusCode === 429;
}

function Fork({
  messageId,
  conversationId: _convoId,
  forkingSupported = false,
  getLatestMessageId,
  isLast = false,
}: ForkProps) {
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const [remember, setRemember] = useState(false);
  /** Per fork, never remembered: a copy without files is a recovery step, not a preference. */
  const [excludeFiles, setExcludeFiles] = useState(false);
  const host = useMessagesHost();
  const forkConversation = host.useForkConversation();
  const {
    option: forkSetting,
    setOption: setForkSetting,
    splitAtTarget,
    setSplitAtTarget,
    rememberOption: rememberGlobal,
    setRememberOption: setRememberGlobal,
  } = host.useForkPreferences();
  const groupId = useId();
  const defaultMode = forkSetting || ForkOptions.TARGET_LEVEL;
  const [selected, setSelected] = useState<string>(defaultMode);
  /** The stored default can change while this toolbar stays mounted (Settings does it), so the
   *  picked mode follows it. Adjusting state during render replaces the pick before the first
   *  paint; an effect would paint the old mode once. */
  const [seenDefault, setSeenDefault] = useState(defaultMode);
  if (seenDefault !== defaultMode) {
    setSeenDefault(defaultMode);
    setSelected(defaultMode);
  }
  const menu = Ariakit.useMenuContext();

  const startFork = (request: TForkConvoRequest) => {
    if (forkConversation == null) {
      return;
    }
    const id = `fork-${request.messageId}`;
    /** Leaving an unsaved draft can call the fork off without an answer, so this one times out. */
    showToast({ id, message: localize('com_ui_fork_processing'), status: 'info' });
    forkConversation(request, {
      onSuccess: () =>
        showToast({ id, message: localize('com_ui_fork_success'), status: 'success' }),
      onError: (error) =>
        showToast({
          id,
          message: isRateLimited(error)
            ? localize('com_ui_fork_error_rate_limit')
            : localize('com_ui_fork_error'),
          status: 'error',
        }),
    });
  };

  const conversationId = _convoId ?? '';
  if (!forkingSupported || forkConversation == null || !conversationId || !messageId) {
    return null;
  }

  const onClick = (option: string) => {
    if (remember) {
      setRememberGlobal(true);
      setForkSetting(option);
    }

    startFork({
      messageId,
      conversationId,
      option,
      splitAtTarget,
      latestMessageId: getLatestMessageId?.(),
      ...(excludeFiles ? { excludeFiles } : {}),
    });
  };

  const scopeOptions = [
    { value: 'before', label: localize('com_ui_fork_scope_before') },
    { value: 'after', label: localize('com_ui_fork_scope_after') },
  ];
  const modeOptions = [
    { value: ForkOptions.DIRECT_PATH, label: localize('com_ui_fork_mode_visible') },
    { value: ForkOptions.INCLUDE_BRANCHES, label: localize('com_ui_fork_mode_branches') },
    { value: ForkOptions.TARGET_LEVEL, label: localize('com_ui_fork_mode_all') },
  ];
  const modeHelp: Record<string, TranslationKeys> = {
    [ForkOptions.DIRECT_PATH]: 'com_ui_fork_desc_visible',
    [ForkOptions.INCLUDE_BRANCHES]: 'com_ui_fork_desc_branches',
    [ForkOptions.TARGET_LEVEL]: 'com_ui_fork_desc_target',
  };

  const icon = <GitFork className="size-[1.1875rem]" aria-hidden="true" />;
  if (rememberGlobal) {
    return (
      <ActionButton
        variant={isLast ? 'message-hover' : 'message-hover-reveal'}
        onClick={() => {
          menu?.hideAll();
          startFork({
            messageId,
            splitAtTarget,
            conversationId,
            option: forkSetting,
            latestMessageId: getLatestMessageId?.(),
          });
        }}
        type="button"
        aria-label={localize('com_ui_fork')}
      >
        {icon}
      </ActionButton>
    );
  }

  /** A label on the left and its control on the right, one line per choice. */
  const row = (labelId: string, label: string, control: React.ReactNode) => (
    <div className="flex items-center justify-between gap-4">
      <span id={labelId} className="text-text-primary text-sm">
        {label}
      </span>
      {control}
    </div>
  );

  return (
    <Flyout label={localize('com_ui_fork')} icon={icon} className="w-[min(22rem,92vw)]">
      <PanelFocus />
      <form
        className="flex flex-col gap-3 p-2"
        onSubmit={(event) => {
          event.preventDefault();
          menu?.hideAll();
          onClick(selected);
        }}
      >
        <div className="flex items-center gap-1">
          <h2 id={`${groupId}-title`} className="text-text-primary text-sm font-semibold">
            {localize('com_ui_fork')}
          </h2>
          <InfoHoverCard
            icon="info"
            label={localize('com_ui_more_info')}
            content={
              <>
                <p>{localize('com_ui_fork_subtitle')}</p>
                <p>
                  {localize(
                    splitAtTarget
                      ? 'com_ui_fork_scope_after_help'
                      : 'com_ui_fork_scope_before_help',
                  )}
                </p>
                <p>{localize(modeHelp[selected] ?? 'com_ui_fork_desc_target')}</p>
              </>
            }
          />
        </div>
        {row(
          `${groupId}-scope`,
          localize('com_ui_fork_copy'),
          <Radio
            tone="raised"
            size="sm"
            options={scopeOptions}
            value={splitAtTarget ? 'after' : 'before'}
            onChange={(value) => setSplitAtTarget(value === 'after')}
            aria-labelledby={`${groupId}-scope`}
          />,
        )}
        {row(
          `${groupId}-mode`,
          localize('com_ui_fork_include'),
          <Radio
            tone="raised"
            size="sm"
            options={modeOptions}
            value={selected}
            onChange={setSelected}
            aria-labelledby={`${groupId}-mode`}
          />,
        )}
        {row(
          `${groupId}-files`,
          localize('com_ui_fork_exclude_files'),
          <Switch
            id="exclude-files-checkbox"
            checked={excludeFiles}
            onCheckedChange={setExcludeFiles}
            aria-labelledby={`${groupId}-files`}
          />,
        )}
        <div className="flex items-center justify-between gap-3 pt-1">
          <CompactCheckbox
            id="remember-checkbox"
            checked={remember}
            onToggle={setRemember}
            label={localize('com_ui_fork_remember')}
          />
          <Button type="submit" variant="default" size="sm">
            {localize('com_ui_fork')}
          </Button>
        </div>
      </form>
    </Flyout>
  );
}

/** Memoized: a send re-renders every row's toolbar, and nothing here depends on it. */
const MemoFork: NamedExoticComponent<ForkProps> = memo(Fork);

export default MemoFork;
