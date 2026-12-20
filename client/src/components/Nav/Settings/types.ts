import { createElement } from 'react';
import { GearIcon, UserIcon } from '@librechat/client';
import { SettingsTabValues } from 'librechat-data-provider';
import { MessageSquare, Database, Brain, Info, Mic, Plug } from 'lucide-react';
import type { ComponentType, ReactNode } from 'react';
import type { TranslationKeys } from '~/hooks';

export type SettingsTab =
  | SettingsTabValues.GENERAL
  | SettingsTabValues.CHAT
  | SettingsTabValues.SPEECH
  | SettingsTabValues.INTEGRATIONS
  | SettingsTabValues.LANGFUSE
  | SettingsTabValues.DATA
  | SettingsTabValues.MEMORIES
  | SettingsTabValues.ACCOUNT
  | SettingsTabValues.ABOUT;

export type SectionId =
  | 'appearance'
  | 'layout'
  | 'notifications'
  | 'accessibility'
  | 'admin'
  | 'sending'
  | 'commands'
  | 'messages'
  | 'conversations'
  | 'prompts'
  | 'stt'
  | 'tts'
  | 'integrations'
  | 'memory'
  | 'saved'
  | 'codeExecution'
  | 'data'
  | 'apiKeys'
  | 'langfuse'
  | 'danger'
  | 'profile'
  | 'security'
  | 'connections'
  | 'billing'
  | 'about';

export interface SettingsContextValue {
  discordManagement?: boolean;
  balanceEnabled: boolean;
  hasAnyPersonalizationFeature: boolean;
  hasMemoryOptOut: boolean;
  /** Memories can be used and read, the permissions the sidebar entry was gated on. */
  hasMemoryAccess: boolean;
  hasStatefulCodeSessions: boolean;
  hasRemoteAgents: boolean;
  hasUserProvidedEndpoints: boolean;
  hasMultiConvo: boolean;
  hasPrompts: boolean;
  isLocalProvider: boolean;
  emailEnabled: boolean;
  allowNameChange: boolean;
  allowEmailChange: boolean;
  passkeyLoginEnabled: boolean;
  hasEventConnections: boolean;
  hasPullRequestConnect: boolean;
  isTwoFactorPolicyProvider: boolean;
  twoFactorEnabled: boolean;
  allowAccountDeletion: boolean;
  aboutEnabled: boolean;
  mascotAllowed: boolean;
  /** The deployment has the session rail and lets it show itself. */
  sessionRailAutoOpenAllowed: boolean;
  engineSTT: string;
  engineTTS: string;
  langfuseConnectionAccess: boolean;
  langfusePromptSyncAccess?: boolean;
  adminPanelURL: string;
  replyTabBadgeAllowed: boolean;
  replyNotificationsAllowed: boolean;
  replyNotificationSoundAllowed: boolean;
  analyticsConfigured: boolean;
}

export interface SettingEntry {
  id: string;
  tab: SettingsTab;
  section: SectionId;
  labelKey: TranslationKeys;
  keywords?: string[];
  Component: ComponentType;
  show?: (ctx: SettingsContextValue) => boolean;
}

export interface SectionMeta {
  id: SectionId;
  labelKey: TranslationKeys;
  icon?: ReactNode;
  /** The section's rows carry their own headings, so it draws none. */
  bare?: boolean;
}

export interface TabMeta {
  id: SettingsTab;
  labelKey: TranslationKeys;
  icon: ReactNode;
  sections: SectionMeta[];
  show?: (ctx: SettingsContextValue) => boolean;
}

function createLangfuseIcon(className: string): ReactNode {
  return createElement('span', {
    className: `${className} inline-block shrink-0 bg-current`,
    'aria-hidden': true,
    style: {
      WebkitMask: 'url(/assets/langfuse-icon-monochrome.svg) center / contain no-repeat',
      mask: 'url(/assets/langfuse-icon-monochrome.svg) center / contain no-repeat',
    },
  });
}

export const TABS: TabMeta[] = [
  {
    id: SettingsTabValues.GENERAL,
    labelKey: 'com_nav_setting_general',
    icon: createElement(GearIcon),
    sections: [
      { id: 'appearance', labelKey: 'com_ui_settings_section_appearance' },
      { id: 'layout', labelKey: 'com_ui_settings_section_layout' },
      { id: 'notifications', labelKey: 'com_ui_settings_section_notifications' },
      { id: 'accessibility', labelKey: 'com_ui_settings_section_accessibility' },
      { id: 'admin', labelKey: 'com_ui_settings_section_admin' },
    ],
  },
  {
    id: SettingsTabValues.CHAT,
    labelKey: 'com_nav_setting_chat',
    icon: createElement(MessageSquare, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [
      { id: 'sending', labelKey: 'com_ui_settings_section_sending' },
      { id: 'commands', labelKey: 'com_ui_settings_section_commands' },
      { id: 'messages', labelKey: 'com_ui_settings_section_messages' },
      { id: 'conversations', labelKey: 'com_ui_settings_section_conversations' },
      { id: 'prompts', labelKey: 'com_ui_settings_section_prompts' },
    ],
  },
  {
    id: SettingsTabValues.SPEECH,
    labelKey: 'com_nav_setting_speech',
    icon: createElement(Mic, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [
      { id: 'stt', labelKey: 'com_ui_settings_section_stt' },
      { id: 'tts', labelKey: 'com_ui_settings_section_tts' },
    ],
  },
  {
    id: SettingsTabValues.INTEGRATIONS,
    labelKey: 'com_ui_integrations',
    icon: createElement(Plug, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [{ id: 'integrations', labelKey: 'com_ui_integrations', bare: true }],
  },
  {
    id: SettingsTabValues.LANGFUSE,
    labelKey: 'com_ui_settings_tab_langfuse',
    icon: createLangfuseIcon('h-4 w-4'),
    sections: [
      {
        id: 'langfuse',
        labelKey: 'com_ui_settings_section_langfuse',
        icon: createLangfuseIcon('h-3.5 w-3.5'),
      },
    ],
    show: (ctx) => ctx.langfuseConnectionAccess || ctx.langfusePromptSyncAccess === true,
  },
  {
    id: SettingsTabValues.DATA,
    labelKey: 'com_ui_settings_tab_data',
    icon: createElement(Database, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [
      { id: 'codeExecution', labelKey: 'com_ui_settings_section_code_execution' },
      { id: 'data', labelKey: 'com_ui_settings_section_data' },
      { id: 'apiKeys', labelKey: 'com_ui_settings_section_api_keys' },
      { id: 'danger', labelKey: 'com_ui_settings_section_danger_zone' },
    ],
  },
  {
    id: SettingsTabValues.MEMORIES,
    labelKey: 'com_ui_memories',
    icon: createElement(Brain, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [
      { id: 'memory', labelKey: 'com_ui_settings_section_memory' },
      { id: 'saved', labelKey: 'com_ui_memories_all' },
    ],
    show: (ctx) => ctx.hasMemoryAccess || ctx.hasMemoryOptOut,
  },
  {
    id: SettingsTabValues.ACCOUNT,
    labelKey: 'com_nav_setting_account',
    icon: createElement(UserIcon),
    sections: [
      { id: 'profile', labelKey: 'com_ui_settings_section_profile' },
      { id: 'security', labelKey: 'com_ui_settings_section_security' },
      { id: 'connections', labelKey: 'com_ui_settings_section_connections' },
      { id: 'billing', labelKey: 'com_ui_settings_section_billing' },
      { id: 'danger', labelKey: 'com_ui_settings_section_danger_zone' },
    ],
  },
  {
    id: SettingsTabValues.ABOUT,
    labelKey: 'com_nav_setting_about',
    icon: createElement(Info, { className: 'icon-sm', 'aria-hidden': true }),
    sections: [{ id: 'about', labelKey: 'com_nav_setting_about' }],
    show: (ctx) => ctx.aboutEnabled,
  },
];
