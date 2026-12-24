import { useCallback, useEffect, useMemo } from 'react';
import copy from 'copy-to-clipboard';
import { useAtomValue, useSetAtom } from 'jotai';
import { useToastContext } from '@librechat/client';
import { useMatch, useNavigate } from 'react-router-dom';
import { useRecoilState, useRecoilValue, useSetRecoilState } from 'recoil';
import { reachRow, useIsSubmitting, finishProgressiveRowMounts } from '@librechat/chat/react';
import {
  PermissionTypes,
  Permissions,
  SettingsTabValues,
  isForcedTemporaryRetention,
} from 'librechat-data-provider';
import {
  bindingDisplayString,
  bindingFromEvent,
  bindingHash,
  bindingToString,
  isMacPlatform,
  parseBinding,
  getFocusedChatPane,
} from '@librechat/chat';
import type { ShortcutBinding } from '@librechat/chat';
import type { ShortcutOverride } from '~/store/misc';
import useOpenConversationId from '~/hooks/Conversations/useOpenConversationId';
import { useArchiveConvoMutation, useGetStartupConfig } from '~/data-provider';
import { runPlaygroundAction } from '~/components/Chat/Playground/state';
import { leaveGuardAtom } from '~/components/Workspace/Page/guard';
import { mainTextareaId, NotificationSeverity } from '~/common';
import { openSettingsAtom } from '~/components/Nav/Settings';
import useSidebarToggle from '~/hooks/Nav/useSidebarToggle';
import { showFilesDialogAtom } from '~/store/filesDialog';
import useNewChat from '~/hooks/Conversations/useNewChat';
import { prepareTextCopy } from '~/utils/clipboard';
import { useHasAccess, useLocalize } from '~/hooks';
import store from '~/store';

const isMac = isMacPlatform;

export type ShortcutDefinition = {
  labelKey: string;
  groupKey: string;
  displayMac: string;
  displayOther: string;
  ariaMac: string;
  ariaOther: string;
};

export const shortcutDefinitions = {
  showShortcuts: {
    labelKey: 'com_shortcut_show_shortcuts',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⌘ ⇧ /',
    displayOther: 'Ctrl+Shift+/',
    ariaMac: 'Meta+Shift+/',
    ariaOther: 'Control+Shift+/',
  },
  newChat: {
    labelKey: 'com_ui_new_chat',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⌘ ⇧ O',
    displayOther: 'Ctrl+Shift+O',
    ariaMac: 'Meta+Shift+O',
    ariaOther: 'Control+Shift+O',
  },
  focusChat: {
    labelKey: 'com_shortcut_focus_chat_input',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⇧ Esc',
    displayOther: 'Shift+Esc',
    ariaMac: 'Shift+Escape',
    ariaOther: 'Shift+Escape',
  },
  focusSelection: {
    labelKey: 'com_shortcut_focus_selection',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌥ F10',
    displayOther: 'Alt+F10',
    ariaMac: 'Alt+F10',
    ariaOther: 'Alt+F10',
  },
  copyLastResponse: {
    labelKey: 'com_shortcut_copy_last_response',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⌘ ⇧ ;',
    displayOther: 'Ctrl+Shift+;',
    ariaMac: 'Meta+Shift+;',
    ariaOther: 'Control+Shift+;',
  },
  uploadFile: {
    labelKey: 'com_shortcut_upload_file',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⌘ ⇧ U',
    displayOther: 'Ctrl+Shift+U',
    ariaMac: 'Meta+Shift+U',
    ariaOther: 'Control+Shift+U',
  },
  toggleSidebar: {
    labelKey: 'com_shortcut_toggle_sidebar',
    groupKey: 'com_shortcut_group_navigation',
    displayMac: '⌘ ⇧ S',
    displayOther: 'Ctrl+Shift+S',
    ariaMac: 'Meta+Shift+S',
    ariaOther: 'Control+Shift+S',
  },
  openModelSelector: {
    labelKey: 'com_shortcut_open_model_selector',
    groupKey: 'com_shortcut_group_navigation',
    displayMac: '⌘ ⇧ M',
    displayOther: 'Ctrl+Shift+M',
    ariaMac: 'Meta+Shift+M',
    ariaOther: 'Control+Shift+M',
  },
  focusSearch: {
    labelKey: 'com_shortcut_focus_search',
    groupKey: 'com_shortcut_group_navigation',
    displayMac: '⌘ /',
    displayOther: 'Ctrl+/',
    ariaMac: 'Meta+/',
    ariaOther: 'Control+/',
  },
  openSettings: {
    labelKey: 'com_nav_settings',
    groupKey: 'com_shortcut_group_navigation',
    displayMac: '⌘ ⇧ ,',
    displayOther: 'Ctrl+Shift+,',
    ariaMac: 'Meta+Shift+,',
    ariaOther: 'Control+Shift+,',
  },
  stopGenerating: {
    labelKey: 'com_nav_stop_generating',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ X',
    displayOther: 'Ctrl+Shift+X',
    ariaMac: 'Meta+Shift+X',
    ariaOther: 'Control+Shift+X',
  },
  escalateSteer: {
    labelKey: 'com_ui_interrupt_steer_now',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ .',
    displayOther: 'Ctrl+Shift+.',
    ariaMac: 'Meta+Shift+.',
    ariaOther: 'Control+Shift+.',
  },
  regenerateResponse: {
    labelKey: 'com_shortcut_regenerate_response',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ E',
    displayOther: 'Ctrl+Shift+E',
    ariaMac: 'Meta+Shift+E',
    ariaOther: 'Control+Shift+E',
  },
  editLastMessage: {
    labelKey: 'com_shortcut_edit_last_message',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ I',
    displayOther: 'Ctrl+Shift+I',
    ariaMac: 'Meta+Shift+I',
    ariaOther: 'Control+Shift+I',
  },
  copyLastCode: {
    labelKey: 'com_shortcut_copy_last_code',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ K',
    displayOther: 'Ctrl+Shift+K',
    ariaMac: 'Meta+Shift+K',
    ariaOther: 'Control+Shift+K',
  },
  scrollToTop: {
    labelKey: 'com_shortcut_scroll_to_top',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ ↑',
    displayOther: 'Ctrl+Shift+↑',
    ariaMac: 'Meta+Shift+ArrowUp',
    ariaOther: 'Control+Shift+ArrowUp',
  },
  scrollToBottom: {
    labelKey: 'com_shortcut_scroll_to_bottom',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ ↓',
    displayOther: 'Ctrl+Shift+↓',
    ariaMac: 'Meta+Shift+ArrowDown',
    ariaOther: 'Control+Shift+ArrowDown',
  },
  toggleTemporaryChat: {
    labelKey: 'com_ui_temporary',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ Y',
    displayOther: 'Ctrl+Shift+Y',
    ariaMac: 'Meta+Shift+Y',
    ariaOther: 'Control+Shift+Y',
  },
  archiveConversation: {
    labelKey: 'com_shortcut_archive_conversation',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ L',
    displayOther: 'Ctrl+Shift+L',
    ariaMac: 'Meta+Shift+L',
    ariaOther: 'Control+Shift+L',
  },
  deleteConversation: {
    labelKey: 'com_shortcut_delete_conversation',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ ⌫',
    displayOther: 'Ctrl+Shift+Backspace',
    ariaMac: 'Meta+Shift+Backspace',
    ariaOther: 'Control+Shift+Backspace',
  },
  submitMessage: {
    labelKey: 'com_shortcut_submit_message',
    groupKey: 'com_shortcut_group_general',
    displayMac: '⌘ ↵',
    displayOther: 'Ctrl+Enter',
    ariaMac: 'Meta+Enter',
    ariaOther: 'Control+Enter',
  },
  bookmarkConversation: {
    labelKey: 'com_shortcut_bookmark_conversation',
    groupKey: 'com_shortcut_group_navigation',
    displayMac: '⌘ ⇧ B',
    displayOther: 'Ctrl+Shift+B',
    ariaMac: 'Meta+Shift+B',
    ariaOther: 'Control+Shift+B',
  },
  continueResponse: {
    labelKey: 'com_shortcut_continue_response',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ C',
    displayOther: 'Ctrl+Shift+C',
    ariaMac: 'Meta+Shift+C',
    ariaOther: 'Control+Shift+C',
  },
  readAloudLastResponse: {
    labelKey: 'com_shortcut_read_aloud',
    groupKey: 'com_shortcut_group_chat',
    displayMac: '⌘ ⇧ V',
    displayOther: 'Ctrl+Shift+V',
    ariaMac: 'Meta+Shift+V',
    ariaOther: 'Control+Shift+V',
  },
  openAgents: {
    labelKey: 'com_shortcut_open_agents',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openPrompts: {
    labelKey: 'com_shortcut_open_prompts',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openMemories: {
    labelKey: 'com_shortcut_open_memories',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openParameters: {
    labelKey: 'com_shortcut_open_parameters',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openFiles: {
    labelKey: 'com_shortcut_open_files',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openBookmarks: {
    labelKey: 'com_shortcut_open_bookmarks',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
  openMCP: {
    labelKey: 'com_shortcut_open_mcp',
    groupKey: 'com_shortcut_group_panels',
    displayMac: '',
    displayOther: '',
    ariaMac: '',
    ariaOther: '',
  },
} as const satisfies Record<string, ShortcutDefinition>;

export type ShortcutActionId = keyof typeof shortcutDefinitions;

/**
 * Shortcuts the window-level handler still runs while an input, textarea, or
 * contenteditable has focus. The composer yields chords bound to these by
 * leaving the keypress unclaimed (no `preventDefault`), so only one handler
 * acts on it.
 */
export const EDITING_ALLOWED_SHORTCUTS: ReadonlySet<ShortcutActionId> = new Set([
  'focusChat',
  'focusSearch',
  'showShortcuts',
  'submitMessage',
  'escalateSteer',
  'uploadFile',
  /* The composer keeps focus across a send, so this is where a user reads the
     hint naming it and where they press it. Filtering it out as an editing
     chord made the one shortcut the composer advertises the one that did
     nothing; it is a no-op whenever no reply is running. */
  'stopGenerating',
]);

export type ShortcutAction = ShortcutDefinition & {
  id: ShortcutActionId;
  /** Returns `false` when the action was a no-op so the native key event is not prevented. */
  run: () => boolean | void;
};

const shortcutActionIds = Object.keys(shortcutDefinitions) as ShortcutActionId[];

function getMainScrollContainer(): Element | null {
  const end = document.getElementById('messages-end');
  let node: HTMLElement | null = end?.parentElement ?? null;
  while (node) {
    const overflowY = getComputedStyle(node).overflowY;
    if ((overflowY === 'auto' || overflowY === 'scroll') && node.scrollHeight > node.clientHeight) {
      return node;
    }
    node = node.parentElement;
  }
  return document.querySelector('main[role="main"]');
}

export function anyModalOpen(): boolean {
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"]');
  for (let i = 0; i < dialogs.length; i++) {
    const dialog = dialogs[i];
    if (dialog.hasAttribute('inert')) {
      continue;
    }
    if (dialog.getAttribute('data-state') === 'closed') {
      continue;
    }
    if (dialog.hasAttribute('hidden')) {
      continue;
    }
    const style = (dialog as HTMLElement).style;
    if (style.display === 'none' || style.visibility === 'hidden') {
      continue;
    }
    const computedStyle = typeof window !== 'undefined' ? window.getComputedStyle(dialog) : null;
    if (computedStyle?.display === 'none' || computedStyle?.visibility === 'hidden') {
      continue;
    }
    return true;
  }
  return false;
}

/**
 * Ariakit menus/popovers render a focus-trapped `role="menu"`/`role="listbox"` overlay rather
 * than a dialog, so they slip past {@link anyModalOpen}. When one is open its focused item is
 * the key event target, so checking the target's ancestry catches it without false positives
 * from hidden menus elsewhere in the tree.
 */
function isWithinOpenMenu(target: HTMLElement | null): boolean {
  return target instanceof Element && target.closest('[role="menu"], [role="listbox"]') != null;
}

function isUnavailableElement(el: HTMLElement): boolean {
  return (
    el.getAttribute('aria-disabled') === 'true' ||
    (el instanceof HTMLButtonElement && el.disabled) ||
    (el instanceof HTMLInputElement && el.disabled)
  );
}

function clickTarget(el: HTMLElement | null | undefined): boolean {
  if (!el || isUnavailableElement(el)) {
    return false;
  }
  el.click();
  return true;
}

function isVisibleElement(el: HTMLElement): boolean {
  for (let current: HTMLElement | null = el; current != null; current = current.parentElement) {
    if (current.hidden) {
      return false;
    }
    const style = current.style;
    const computedStyle = typeof window !== 'undefined' ? window.getComputedStyle(current) : null;
    if (
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      computedStyle?.display === 'none' ||
      computedStyle?.visibility === 'hidden'
    ) {
      return false;
    }
  }
  return true;
}

function clickElement(selector: string): boolean {
  const elements = document.querySelectorAll<HTMLElement>(selector);
  for (const element of elements) {
    if (!isUnavailableElement(element) && isVisibleElement(element)) {
      element.click();
      return true;
    }
  }
  return false;
}

/**
 * The last turn matching `selector`, with its toolbar in the document. A long thread leaves the
 * toolbar out of a row until the row has been near the viewport, and a shortcut reaches the
 * thread's last turns from wherever the reader is.
 */
function lastTurn(selector: string): Element | null {
  const turns = document.querySelectorAll(selector);
  const turn = turns.length > 0 ? turns[turns.length - 1] : null;
  reachRow(turn?.closest('.message-render'));
  return turn;
}

function clickLastElement(selector: string): boolean {
  const elements = document.querySelectorAll<HTMLElement>(selector);
  return clickTarget(elements[elements.length - 1]);
}

function defaultAria(actionId: ShortcutActionId): string {
  const def = shortcutDefinitions[actionId];
  return isMac ? def.ariaMac : def.ariaOther;
}

/**
 * Resolves one owner per chord, with persisted user choices ahead of defaults.
 *
 * This ordering matters when a release adds a new default chord that was
 * previously free: an existing custom binding must keep working instead of
 * being silently shadowed by the new action. Losers resolve to `null`, so the
 * dispatcher, shortcut dialog, tooltips, and `aria-keyshortcuts` all describe
 * the same effective ownership.
 */
export function resolveShortcutBindings(
  overrides: Record<string, ShortcutOverride>,
): Map<ShortcutActionId, ShortcutBinding | null> {
  const resolved = new Map<ShortcutActionId, ShortcutBinding | null>();
  const claimed = new Set<string>();
  const explicit = new Set<ShortcutActionId>();

  for (const id of shortcutActionIds) {
    const override = overrides[id];
    let platformValue: string | null | undefined;
    if (override != null) {
      platformValue = isMac ? override.mac : override.other;
    }
    /** Editing the other platform stores this platform's default alongside it.
     *  That copied default is not a user claim here and must still yield to a
     *  genuinely custom binding on the current platform. */
    if (platformValue === undefined || platformValue === defaultAria(id)) {
      continue;
    }
    explicit.add(id);
    const binding = parseBinding(platformValue);
    if (binding == null) {
      resolved.set(id, null);
      continue;
    }
    const hash = bindingHash(binding);
    if (claimed.has(hash)) {
      resolved.set(id, null);
      continue;
    }
    claimed.add(hash);
    resolved.set(id, binding);
  }

  for (const id of shortcutActionIds) {
    if (explicit.has(id)) {
      continue;
    }
    const binding = parseBinding(defaultAria(id));
    if (binding == null) {
      resolved.set(id, null);
      continue;
    }
    const hash = bindingHash(binding);
    if (claimed.has(hash)) {
      resolved.set(id, null);
      continue;
    }
    claimed.add(hash);
    resolved.set(id, binding);
  }

  return resolved;
}

export function isOverridden(actionId: ShortcutActionId, override?: ShortcutOverride): boolean {
  if (!override) return false;
  const platformValue = isMac ? override.mac : override.other;
  if (platformValue === null) return true;
  if (typeof platformValue !== 'string') return false;
  return platformValue !== defaultAria(actionId);
}

export function useShortcutActions(): ShortcutAction[] {
  const navigate = useNavigate();
  const localize = useLocalize();
  const { startNewChat, newConversation } = useNewChat();
  const { showToast } = useToastContext();
  const routeMatch = useMatch('/c/:conversationId');
  const routeConvoId = routeMatch?.params.conversationId ?? null;
  const conversation = useRecoilValue(store.conversationByIndex(0));
  const isSubmitting = useIsSubmitting(0);
  const sidebarExpanded = useRecoilValue(store.sidebarExpanded);
  const { setSidebarOpen, toggleSidebar } = useSidebarToggle();
  const setShowShortcutsDialog = useSetRecoilState(store.showShortcutsDialog);
  const setShowFilesDialog = useSetAtom(showFilesDialogAtom);
  const openSettingsTab = useSetAtom(openSettingsAtom);
  const canUseMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.USE,
  });
  const canReadMemories = useHasAccess({
    permissionType: PermissionTypes.MEMORIES,
    permission: Permissions.READ,
  });
  const setIsTemporary = useSetRecoilState(store.isTemporary);
  const setDeleteTarget = useSetRecoilState(store.keyboardDeleteTarget);
  const hasAccessToTemporaryChat = useHasAccess({
    permissionType: PermissionTypes.TEMPORARY_CHAT,
    permission: Permissions.USE,
  });
  const { data: startupConfig } = useGetStartupConfig();
  const isRetentionEnforced = isForcedTemporaryRetention(startupConfig?.interface?.retentionMode);

  const archiveMutation = useArchiveConvoMutation();
  const run = useSetAtom(runPlaygroundAction);
  /** The archive outlives the key press: the chat it replaces is the one open when it lands. */
  const getOpenConversationId = useOpenConversationId();

  const handleShowShortcuts = useCallback(() => {
    setShowShortcutsDialog((prev) => !prev);
    return true;
  }, [setShowShortcutsDialog]);

  const leaveGuard = useAtomValue(leaveGuardAtom);
  const handleNewChat = useCallback(() => {
    /* An editor with unsaved edits asks first; a new chat would drop them. */
    if (leaveGuard) {
      leaveGuard(startNewChat);
      return true;
    }
    startNewChat();
    return true;
  }, [leaveGuard, startNewChat]);

  const handleFocusChatInput = useCallback(() => {
    const textarea = document.getElementById(mainTextareaId) as HTMLTextAreaElement | null;
    if (!textarea) {
      return false;
    }
    textarea.focus();
    return true;
  }, []);

  const handleToggleSidebar = useCallback(() => {
    toggleSidebar();
    return true;
  }, [toggleSidebar]);

  const handleOpenModelSelector = useCallback(
    () => clickElement('[data-testid="model-selector-button"]'),
    [],
  );

  const handleFocusSearch = useCallback(() => {
    const focusSearchInput = () => {
      const input = document.querySelector<HTMLInputElement>(
        'input[data-testid="nav-search-input"]',
      );
      if (!input) {
        return false;
      }
      input.focus();
      return true;
    };

    const panelButton = document.querySelector<HTMLButtonElement>(
      '[data-testid="nav-panel-conversations"]',
    );
    let switchedPanel = false;
    if (
      panelButton &&
      !isUnavailableElement(panelButton) &&
      panelButton.getAttribute('aria-pressed') !== 'true'
    ) {
      switchedPanel = true;
      panelButton.click();
    }

    if (!sidebarExpanded) {
      /** The focus rides `afterSlide` + a zero timer: it must queue behind
       * the deferred flip's commit (which un-inerts the drawer), where a
       * fixed 350ms guess could fire into the still-inert drawer and be
       * silently ignored. */
      setSidebarOpen(true, () => {
        setTimeout(focusSearchInput, 0);
      });
      return true;
    }

    if (switchedPanel) {
      setTimeout(focusSearchInput, 350);
      return true;
    }

    return focusSearchInput();
  }, [sidebarExpanded, setSidebarOpen]);

  const handleCopyLastResponse = useCallback(() => {
    lastTurn('.agent-turn');
    return clickLastElement('[data-testid="copy-response-button"]');
  }, []);

  const handleCopyLastCode = useCallback(() => {
    const readLast = () => {
      const blocks = document.querySelectorAll('.agent-turn pre code');
      return blocks[blocks.length - 1]?.textContent?.trim() ?? '';
    };
    let finish: ReturnType<typeof prepareTextCopy>;
    let text = '';
    const beforeMount = () => {
      finish ??= prepareTextCopy();
    };
    try {
      // If the thread opened at its start, its latest rows may not be mounted yet.
      finishProgressiveRowMounts('later', beforeMount);
      text = readLast();
      if (!text && finishProgressiveRowMounts('all', beforeMount)) {
        text = readLast();
      }
      return text !== '' && (finish != null || copy(text, { format: 'text/plain' }));
    } finally {
      finish?.(text);
    }
  }, []);

  const handleStopGenerating = useCallback(() => {
    const focusedPane = getFocusedChatPane();
    const scoped = focusedPane?.querySelector<HTMLElement>(
      '[data-testid="stop-generation-button"]',
    );
    if (focusedPane == null) {
      /** A run with a drafted follow-up keeps its stop control mounted but
       *  hidden behind the send button, and stop must still reach it. */
      return (
        clickElement('[data-testid="stop-generation-button"]') ||
        Array.from(
          document.querySelectorAll<HTMLElement>('[data-testid="stop-generation-button"]'),
        ).some(clickTarget)
      );
    }
    return scoped != null ? clickTarget(scoped) : false;
  }, []);

  const handleRegenerateResponse = useCallback(
    () => clickElement('[data-testid="regenerate-generation-button"]'),
    [],
  );

  /** Escalate the newest waiting message to an interrupt by pressing its own
   *  visible arrow control, so the shortcut can never diverge from the
   *  button's semantics. A waiting steer bubble beats a queued follow-up (it
   *  is closer to the run); newest-last matches how both stacks append. */
  const handleEscalateSteer = useCallback(() => {
    const focusedPane = getFocusedChatPane();
    const scope: ParentNode = focusedPane ?? document;
    const active = scope.querySelector<HTMLButtonElement>('[data-escalate-steer-active="true"]');
    if (clickTarget(active)) {
      return true;
    }

    const pick = (surface: string) => {
      const list = scope.querySelectorAll<HTMLButtonElement>(`[data-escalate-steer="${surface}"]`);
      for (let i = list.length - 1; i >= 0; i--) {
        if (!isUnavailableElement(list[i])) {
          return list[i];
        }
      }
      return null;
    };
    return clickTarget(pick('bubble') ?? pick('queued'));
  }, []);

  const handleEditLastMessage = useCallback(() => {
    const last = lastTurn('.user-turn');
    if (!last) {
      return false;
    }
    const editBtn = last.querySelector<HTMLButtonElement>('button[id^="edit-"]');
    if (!editBtn) {
      return false;
    }
    editBtn.click();
    return true;
  }, []);

  const handleScrollToTop = useCallback(() => {
    const container = getMainScrollContainer();
    if (container) {
      container.scrollTo({ top: 0, behavior: 'auto' });
      return true;
    }
    window.scrollTo({ top: 0, behavior: 'auto' });
    return true;
  }, []);

  const handleScrollToBottom = useCallback(() => {
    const container = getMainScrollContainer();
    if (container) {
      container.scrollTo({ top: container.scrollHeight, behavior: 'auto' });
      return true;
    }
    window.scrollTo({ top: document.body.scrollHeight, behavior: 'auto' });
    return true;
  }, []);

  const handleOpenSettings = useCallback(() => {
    const btn = document.querySelector<HTMLElement>('[data-testid="nav-user"]');
    if (!btn || isUnavailableElement(btn)) {
      return false;
    }
    const openSettingsItem = () => {
      const settingsItem = document.querySelector<HTMLElement>('[data-testid="nav-settings"]');
      return clickTarget(settingsItem);
    };
    if (btn.getAttribute('aria-expanded') === 'true') {
      return openSettingsItem();
    }
    btn.click();
    setTimeout(openSettingsItem, 150);
    return true;
  }, []);

  const handleToggleTemporaryChat = useCallback(() => {
    if (hasAccessToTemporaryChat !== true || isRetentionEnforced) {
      return false;
    }
    if (!routeConvoId) {
      return false;
    }
    const hasMessages = Array.isArray(conversation?.messages) && conversation.messages.length >= 1;
    if (hasMessages || isSubmitting) {
      return false;
    }
    setIsTemporary((prev) => !prev);
    return true;
  }, [
    hasAccessToTemporaryChat,
    isRetentionEnforced,
    routeConvoId,
    conversation?.messages,
    isSubmitting,
    setIsTemporary,
  ]);

  const handleUploadFile = useCallback(() => {
    /* Same resolution as the stop shortcut, and for the same reason: both
       split panes mount a composer advertising this shortcut, so attach to the
       one the user is focused in rather than always the first in the document.
       The document-wide lookups behind it cover focus sitting outside any
       composer, and `#attach-file` is the single-instance legacy control. */
    const focusedPane = getFocusedChatPane();
    const scoped = focusedPane?.querySelector<HTMLElement>(
      '[data-testid="composer-palette-button"]',
    );
    if (scoped != null) {
      /* During dictation this disclosure becomes Cancel. The upload shortcut
         must remain a no-op instead of discarding the focused pane's take, and
         must not fall through to a different pane. */
      if (scoped.dataset.uploadShortcut !== 'true') {
        return false;
      }
      return clickTarget(scoped);
    }
    const btn =
      document.querySelector<HTMLElement>(
        '[data-testid="composer-palette-button"][data-upload-shortcut="true"]',
      ) ??
      document.querySelector<HTMLButtonElement>('#attach-file-menu-button') ??
      document.querySelector<HTMLButtonElement>('#attach-file-button') ??
      document.querySelector<HTMLButtonElement>('#attach-file');
    return clickTarget(btn);
  }, []);

  const handleArchiveConversation = useCallback(() => {
    const convoId = conversation?.conversationId;
    if (!convoId || convoId === 'new') {
      return false;
    }
    if (routeConvoId !== convoId) {
      return false;
    }
    if (archiveMutation.isLoading) {
      return false;
    }
    run(
      () =>
        archiveMutation.mutate(
          { conversationId: convoId, isArchived: true },
          {
            onSuccess: () => {
              if (getOpenConversationId() !== convoId) {
                return;
              }
              newConversation();
              navigate('/c/new', { replace: true });
            },
            onError: () => {
              showToast({
                message: localize('com_ui_archive_error'),
                severity: NotificationSeverity.ERROR,
                showIcon: true,
              });
            },
          },
        ),
      convoId,
    );
    return true;
  }, [
    run,
    localize,
    showToast,
    routeConvoId,
    archiveMutation,
    getOpenConversationId,
    newConversation,
    navigate,
    conversation?.conversationId,
  ]);

  const handleDeleteConversation = useCallback(() => {
    const convoId = conversation?.conversationId;
    if (!convoId || convoId === 'new') {
      return false;
    }
    if (routeConvoId !== convoId) {
      return false;
    }
    setDeleteTarget({ conversationId: convoId, title: conversation?.title ?? '' });
    return true;
  }, [conversation?.conversationId, conversation?.title, routeConvoId, setDeleteTarget]);

  /** The composer of the pane holding focus, as stop and upload resolve theirs. */
  const handleSubmitMessage = useCallback(() => {
    const scope: ParentNode = getFocusedChatPane() ?? document;
    const btn = scope.querySelector<HTMLButtonElement>('[data-testid="send-button"]');
    return clickTarget(btn);
  }, []);

  const handleContinueResponse = useCallback(
    () => clickElement('[data-testid="continue-generation-button"]'),
    [],
  );

  const handleReadAloudLastResponse = useCallback(
    () => clickElement('[data-testid="read-aloud-button"]'),
    [],
  );

  const handleBookmarkConversation = useCallback(() => clickElement('#bookmark-menu-button'), []);

  const handleOpenPanel = useCallback(
    (panelId: string) => {
      const activatePanel = () => {
        const btn = document.querySelector<HTMLButtonElement>(
          `[data-testid="nav-panel-${panelId}"]`,
        );
        if (!btn || isUnavailableElement(btn)) {
          return false;
        }
        if (btn.getAttribute('aria-pressed') !== 'true') {
          btn.click();
          return true;
        }
        return false;
      };

      const btn = document.querySelector<HTMLButtonElement>(`[data-testid="nav-panel-${panelId}"]`);
      if (!btn || isUnavailableElement(btn)) {
        return false;
      }

      if (!sidebarExpanded) {
        /** Queued behind the deferred flip's commit, like the search focus
         * above — the panel button is unreachable while the drawer is
         * inert. */
        setSidebarOpen(true, () => {
          setTimeout(activatePanel, 0);
        });
        return true;
      }

      return activatePanel();
    },
    [sidebarExpanded, setSidebarOpen],
  );

  const handleOpenAgents = useCallback(() => handleOpenPanel('agents'), [handleOpenPanel]);
  const handleOpenPrompts = useCallback(() => handleOpenPanel('prompts'), [handleOpenPanel]);
  const handleOpenMemories = useCallback(() => {
    if (!canUseMemories || !canReadMemories) {
      return false;
    }
    openSettingsTab({ tab: SettingsTabValues.MEMORIES });
    return true;
  }, [canUseMemories, canReadMemories, openSettingsTab]);
  const handleOpenParameters = useCallback(() => handleOpenPanel('parameters'), [handleOpenPanel]);
  /* The file manager moved out of the side panel and into a dialog, so there is
     no `nav-panel-files` button left for `handleOpenPanel` to find. */
  const handleOpenFiles = useCallback(() => {
    setShowFilesDialog(true);
    return true;
  }, [setShowFilesDialog]);
  const handleOpenBookmarks = useCallback(() => handleOpenPanel('bookmarks'), [handleOpenPanel]);
  const handleOpenMCP = useCallback(() => handleOpenPanel('mcp-builder'), [handleOpenPanel]);

  const handlers = useMemo<Record<ShortcutActionId, () => boolean | void>>(
    () => ({
      showShortcuts: handleShowShortcuts,
      newChat: handleNewChat,
      focusChat: handleFocusChatInput,
      /** `SelectionMenu` claims the chord itself while it is shown. Without it there is nothing
       *  to focus. */
      focusSelection: () => false,
      copyLastResponse: handleCopyLastResponse,
      uploadFile: handleUploadFile,
      toggleSidebar: handleToggleSidebar,
      openModelSelector: handleOpenModelSelector,
      focusSearch: handleFocusSearch,
      openSettings: handleOpenSettings,
      stopGenerating: handleStopGenerating,
      escalateSteer: handleEscalateSteer,
      regenerateResponse: handleRegenerateResponse,
      editLastMessage: handleEditLastMessage,
      copyLastCode: handleCopyLastCode,
      scrollToTop: handleScrollToTop,
      scrollToBottom: handleScrollToBottom,
      toggleTemporaryChat: handleToggleTemporaryChat,
      archiveConversation: handleArchiveConversation,
      deleteConversation: handleDeleteConversation,
      submitMessage: handleSubmitMessage,
      bookmarkConversation: handleBookmarkConversation,
      continueResponse: handleContinueResponse,
      readAloudLastResponse: handleReadAloudLastResponse,
      openAgents: handleOpenAgents,
      openPrompts: handleOpenPrompts,
      openMemories: handleOpenMemories,
      openParameters: handleOpenParameters,
      openFiles: handleOpenFiles,
      openBookmarks: handleOpenBookmarks,
      openMCP: handleOpenMCP,
    }),
    [
      handleShowShortcuts,
      handleNewChat,
      handleFocusChatInput,
      handleCopyLastResponse,
      handleUploadFile,
      handleToggleSidebar,
      handleOpenModelSelector,
      handleEscalateSteer,
      handleFocusSearch,
      handleOpenSettings,
      handleStopGenerating,
      handleRegenerateResponse,
      handleEditLastMessage,
      handleCopyLastCode,
      handleScrollToTop,
      handleScrollToBottom,
      handleToggleTemporaryChat,
      handleArchiveConversation,
      handleDeleteConversation,
      handleSubmitMessage,
      handleBookmarkConversation,
      handleContinueResponse,
      handleReadAloudLastResponse,
      handleOpenAgents,
      handleOpenPrompts,
      handleOpenMemories,
      handleOpenParameters,
      handleOpenFiles,
      handleOpenBookmarks,
      handleOpenMCP,
    ],
  );

  return useMemo(
    () =>
      shortcutActionIds.map((id) => ({
        id,
        ...shortcutDefinitions[id],
        run: handlers[id],
      })),
    [handlers],
  );
}

export function useShortcutDisplay(actionId?: ShortcutActionId): string {
  const overrides = useRecoilValue(store.customShortcuts);
  const enabled = useRecoilValue(store.shortcutsEnabled);
  return useMemo(() => {
    if (!actionId || !enabled) return '';
    const binding = resolveShortcutBindings(overrides).get(actionId) ?? null;
    return binding ? bindingDisplayString(binding, isMac) : '';
  }, [actionId, overrides, enabled]);
}

export function useShortcutAriaKey(actionId?: ShortcutActionId): string | undefined {
  const overrides = useRecoilValue(store.customShortcuts);
  const enabled = useRecoilValue(store.shortcutsEnabled);
  return useMemo(() => {
    if (!actionId || !enabled) return undefined;
    const binding = resolveShortcutBindings(overrides).get(actionId) ?? null;
    return binding ? (bindingToString(binding) ?? undefined) : undefined;
  }, [actionId, overrides, enabled]);
}

export function useShortcutHint(actionId: ShortcutActionId | undefined, label: string): string {
  const display = useShortcutDisplay(actionId);
  return display ? `${label} (${display})` : label;
}

export type ShortcutBindingInfo = {
  id: ShortcutActionId;
  binding: ShortcutBinding | null;
  isCustom: boolean;
  groupKey: string;
  labelKey: string;
};

export function useShortcutBindings(): {
  bindings: ShortcutBindingInfo[];
  bindingMap: Map<string, ShortcutActionId>;
  setBinding: (id: ShortcutActionId, binding: ShortcutBinding | null) => void;
  resetBinding: (id: ShortcutActionId) => void;
  resetAll: () => void;
} {
  const [overrides, setOverrides] = useRecoilState(store.customShortcuts);

  const resolvedBindings = useMemo(() => resolveShortcutBindings(overrides), [overrides]);

  const bindings = useMemo<ShortcutBindingInfo[]>(
    () =>
      shortcutActionIds.map((id) => {
        const def = shortcutDefinitions[id];
        const override = overrides[id];
        const binding = resolvedBindings.get(id) ?? null;
        return {
          id,
          binding,
          isCustom: isOverridden(id, override),
          groupKey: def.groupKey,
          labelKey: def.labelKey,
        };
      }),
    [overrides, resolvedBindings],
  );

  const bindingMap = useMemo<Map<string, ShortcutActionId>>(() => {
    const map = new Map<string, ShortcutActionId>();
    for (const info of bindings) {
      if (info.binding) {
        map.set(bindingHash(info.binding), info.id);
      }
    }
    return map;
  }, [bindings]);

  const setBinding = useCallback(
    (id: ShortcutActionId, binding: ShortcutBinding | null) => {
      setOverrides((prev) => {
        const next = { ...prev };
        const def = shortcutDefinitions[id];
        const platformKey: keyof ShortcutOverride = isMac ? 'mac' : 'other';
        const existing = next[id] ?? { mac: def.ariaMac, other: def.ariaOther };
        const updated: ShortcutOverride = { ...existing };
        updated[platformKey] = binding ? bindingToString(binding) : null;

        const matchesDefault = updated.mac === def.ariaMac && updated.other === def.ariaOther;

        if (matchesDefault) {
          delete next[id];
        } else {
          next[id] = updated;
        }
        return next;
      });
    },
    [setOverrides],
  );

  const resetBinding = useCallback(
    (id: ShortcutActionId) => {
      setOverrides((prev) => {
        if (!prev[id]) return prev;
        const next = { ...prev };
        delete next[id];
        return next;
      });
    },
    [setOverrides],
  );

  const resetAll = useCallback(() => {
    setOverrides({});
  }, [setOverrides]);

  return { bindings, bindingMap, setBinding, resetBinding, resetAll };
}

export default function useKeyboardShortcuts() {
  const actions = useShortcutActions();
  const overrides = useRecoilValue(store.customShortcuts);
  const shortcutsDialogOpen = useRecoilValue(store.showShortcutsDialog);
  const shortcutsEnabled = useRecoilValue(store.shortcutsEnabled);

  const actionMap = useMemo(() => new Map(actions.map((action) => [action.id, action])), [actions]);

  const resolvedBindings = useMemo(() => resolveShortcutBindings(overrides), [overrides]);

  const bindingMap = useMemo<Map<string, ShortcutActionId>>(() => {
    const map = new Map<string, ShortcutActionId>();
    for (const id of shortcutActionIds) {
      const binding = resolvedBindings.get(id) ?? null;
      if (binding) {
        map.set(bindingHash(binding), id);
      }
    }
    return map;
  }, [resolvedBindings]);

  const handler = useCallback(
    (e: KeyboardEvent) => {
      if (!shortcutsEnabled) {
        return;
      }

      if (e.repeat) {
        return;
      }

      if (e.defaultPrevented) {
        return;
      }

      const binding = bindingFromEvent(e);
      if (!binding) {
        return;
      }

      const matchedId = bindingMap.get(bindingHash(binding));
      if (!matchedId) {
        return;
      }

      const target = e.target as HTMLElement | null;

      const isStopGenerating = matchedId === 'stopGenerating';
      if (shortcutsDialogOpen) {
        if (matchedId !== 'showShortcuts' && !isStopGenerating) {
          return;
        }
      } else if (!isStopGenerating && (anyModalOpen() || isWithinOpenMenu(target))) {
        return;
      }

      const tagName = target?.tagName;
      const isEditing =
        tagName === 'INPUT' || tagName === 'TEXTAREA' || target?.isContentEditable === true;
      const isMainTextarea = target?.id === mainTextareaId;

      if (
        matchedId === 'submitMessage' &&
        ((isMainTextarea && e.key === 'Enter') || (isEditing && !isMainTextarea))
      ) {
        return;
      }

      if (!isStopGenerating && isEditing && !EDITING_ALLOWED_SHORTCUTS.has(matchedId)) {
        return;
      }

      const handled = actionMap.get(matchedId)?.run();
      if (handled !== false) {
        e.preventDefault();
      }
    },
    [actionMap, bindingMap, shortcutsDialogOpen, shortcutsEnabled],
  );

  useEffect(() => {
    /** window, not document: every element- and document-level owner sits
     *  earlier in the bubble path, so their `preventDefault` claims are
     *  visible here regardless of mount or registration order. */
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handler]);
}

export { isMac };
