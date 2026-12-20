import { SettingsTabValues } from 'librechat-data-provider';
import type { SettingEntry } from './types';
import {
  unseenTabBadgeAtom,
  replyNotificationsAtom,
  replyNotificationSoundAtom,
  unlockReplyNotificationSound,
  requestReplyNotificationPermission,
} from '~/hooks';
import {
  TextToSpeechSwitch,
  VoiceDropdown,
  CacheTTSSwitch,
  AutomaticPlaybackSwitch,
  CloudBrowserVoicesSwitch,
  PlaybackRate,
} from '../SettingsTabs/Speech/TTS';
import {
  SpeechToTextSwitch,
  LanguageSTTDropdown,
  AutoTranscribeAudioSwitch,
  AutoSendTextSelector,
  DecibelSelector,
} from '../SettingsTabs/Speech/STT';
import { EngineSTTSetting, EngineTTSSetting, SpeechInputPresetSetting } from './SpeechControls';
import EnableTwoFactorItem from '../SettingsTabs/Account/TwoFactorAuthentication';
import LangfuseConnection from '../SettingsTabs/Integrations/LangfuseConnection';
import ClockFormatSelector from '../SettingsTabs/General/ClockFormatSelector';
import ImportConversations from '../SettingsTabs/Data/ImportConversations';
import AnalyticsConsentToggle from '../SettingsTabs/Data/AnalyticsConsent';
import WeekStartSelector from '../SettingsTabs/General/WeekStartSelector';
import SettingsConnections from '~/components/Events/SettingsConnections';
import SavedMemories from '~/components/SidePanel/Memories/SavedMemories';
import { ArchiveAllChats } from '../SettingsTabs/Data/ArchiveAllChats';
import { toggleControl, ThemeSetting, LangSetting } from './controls';
import BackupCodesItem from '../SettingsTabs/Account/BackupCodesItem';
import UiScaleSelector from '../SettingsTabs/General/UiScaleSelector';
import { sessionRailAutoOpen } from '~/components/Chat/Session/state';
import FontSizeSelector from '../SettingsTabs/Chat/FontSizeSelector';
import DiscordSettings from '~/components/Channels/discord/Settings';
import ChatTitleInTab from '../SettingsTabs/General/ChatTitleInTab';
import SidebarContent from '../SettingsTabs/General/SidebarContent';
import DuringRunAction from '../SettingsTabs/Chat/DuringRunAction';
import SidebarLabels from '../SettingsTabs/General/SidebarLabels';
import DeleteAccount from '../SettingsTabs/Account/DeleteAccount';
import StatefulWorkspaceDefault from './StatefulWorkspaceDefault';
import { ForkSettings } from '../SettingsTabs/Chat/ForkSettings';
import LinksSettings from '~/components/Channels/LinksSettings';
import ChatDirection from '../SettingsTabs/Chat/ChatDirection';
import { DeleteCache } from '../SettingsTabs/Data/DeleteCache';
import { ManageFiles } from '../SettingsTabs/Data/ManageFiles';
import { smoothStreamingAtom } from '~/store/smoothStreaming';
import ChangeEmail from '../SettingsTabs/Account/ChangeEmail';
import { RevokeKeys } from '../SettingsTabs/Data/RevokeKeys';
import { ClearChats } from '../SettingsTabs/Data/ClearChats';
import { TokenCredits, AutoRefill } from './BillingControls';
import AdminPanel from '../SettingsTabs/General/AdminPanel';
import SharedLinks from '../SettingsTabs/Data/SharedLinks';
import ImageResize from '../SettingsTabs/Chat/ImageResize';
import Workspaces from '~/components/Channels/Workspaces';
import Passkeys from '../SettingsTabs/Account/Passkeys';
import { showThinkingAtom } from '~/store/showThinking';
import ProviderKeys from '../SettingsTabs/ProviderKeys';
import { STTEndpoints, TTSEndpoints } from '~/common';
import { showLiaAtom } from '~/components/Lia/store';
import { autoScrollAtom } from '~/store/autoScroll';
import Avatar from '../SettingsTabs/Account/Avatar';
import ConnectedAccounts from './ConnectedAccounts';
import CodeEnvironments from './CodeEnvironments';
import About from '../SettingsTabs/About/About';
import ApiKeys from '../SettingsTabs/ApiKeys';
import MemoryToggle from './MemoryToggle';
import DisplayName from './DisplayName';
import store from '~/store';

const { GENERAL, CHAT, SPEECH, DATA, MEMORIES, ACCOUNT, ABOUT } = SettingsTabValues;

export const registry: SettingEntry[] = [
  // General · Appearance
  {
    id: 'theme',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_theme',
    keywords: [
      'dark',
      'light',
      'appearance',
      'color',
      'contrast',
      'high contrast',
      'accessibility',
    ],
    Component: ThemeSetting,
  },
  {
    id: 'language',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_language',
    keywords: ['locale', 'translation'],
    Component: LangSetting,
  },
  {
    id: 'fontSize',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_font_size',
    keywords: ['text', 'zoom'],
    Component: FontSizeSelector,
  },
  {
    id: 'uiScale',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_ui_scale',
    keywords: ['zoom', 'scale', 'size', 'interface', 'display'],
    Component: UiScaleSelector,
  },
  {
    id: 'chatDirection',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_chat_direction',
    keywords: ['rtl', 'ltr'],
    Component: ChatDirection,
  },
  {
    id: 'clockFormat',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_clock_format',
    keywords: ['time', '12-hour', '24-hour', 'am', 'pm', 'meridiem'],
    Component: ClockFormatSelector,
  },
  {
    id: 'weekStart',
    tab: GENERAL,
    section: 'appearance',
    labelKey: 'com_nav_week_start',
    keywords: ['week', 'calendar', 'sunday', 'monday'],
    /* Hidden: default Sunday; not locked via interface. */
    show: () => false,
    Component: WeekStartSelector,
  },
  // General · Layout
  {
    id: 'sidebarContent',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_sidebar_content',
    keywords: ['sidebar', 'workspace', 'pages', 'navigation', 'panels'],
    /* Hidden: default workspace mode; not locked via interface.sidebarPresentation. */
    show: () => false,
    Component: SidebarContent,
  },
  {
    id: 'sidebarLabels',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_sidebar_labels',
    keywords: ['sidebar', 'navigation', 'icons', 'labels', 'compact'],
    /* Hidden: default labels on; not locked via interface.sidebarLabels. */
    show: () => false,
    Component: SidebarLabels,
  },
  {
    id: 'maximizeChatSpace',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_maximize_chat_space',
    show: () => false,
    Component: toggleControl({
      stateAtom: store.maximizeChatSpace,
      localizationKey: 'com_nav_maximize_chat_space',
      switchId: 'maximizeChatSpace',
    }),
  },
  {
    id: 'centerFormOnLanding',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_center_chat_input',
    show: () => false,
    Component: toggleControl({
      stateAtom: store.centerFormOnLanding,
      localizationKey: 'com_nav_center_chat_input',
      switchId: 'centerFormOnLanding',
    }),
  },
  {
    id: 'showLia',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_show_lia',
    keywords: ['mascot', 'lia', 'fun', 'animation', 'welcome'],
    /* Hidden: Bayan on by default when interface.mascot allows it. */
    show: () => false,
    Component: toggleControl({
      stateAtom: showLiaAtom,
      localizationKey: 'com_nav_show_lia',
      switchId: 'showLia',
      hoverCardText: 'com_nav_info_show_lia',
      beta: true,
    }),
  },
  {
    id: 'showScrollButton',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_scroll_button',
    show: () => false,
    Component: toggleControl({
      stateAtom: store.showScrollButton,
      localizationKey: 'com_nav_scroll_button',
      switchId: 'showScrollButton',
    }),
  },
  {
    id: 'sessionRailAutoOpen',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_session_rail_auto_open',
    keywords: ['session', 'rail', 'background', 'tasks', 'subagents', 'sidebar', 'panel'],
    show: (ctx) => ctx.sessionRailAutoOpenAllowed,
    Component: toggleControl({
      stateAtom: sessionRailAutoOpen,
      localizationKey: 'com_nav_session_rail_auto_open',
      switchId: 'sessionRailAutoOpen',
      hoverCardText: 'com_nav_info_session_rail_auto_open',
    }),
  },
  {
    id: 'mobileDrawerStrip',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_mobile_drawer_strip',
    keywords: ['mobile', 'sidebar', 'drawer', 'swipe'],
    Component: toggleControl({
      stateAtom: store.mobileDrawerStrip,
      localizationKey: 'com_nav_mobile_drawer_strip',
      hoverCardText: 'com_nav_mobile_drawer_strip_info',
      switchId: 'mobileDrawerStrip',
    }),
  },
  {
    id: 'chatTitleInTab',
    tab: GENERAL,
    section: 'layout',
    labelKey: 'com_nav_chat_title_in_tab',
    keywords: ['tab', 'title', 'browser', 'window'],
    Component: ChatTitleInTab,
  },
  // General · Notifications
  {
    id: 'unseenTabBadge',
    tab: GENERAL,
    section: 'notifications',
    show: (ctx) => ctx.replyTabBadgeAllowed,
    labelKey: 'com_nav_unseen_tab_badge',
    Component: toggleControl({
      stateAtom: unseenTabBadgeAtom,
      localizationKey: 'com_nav_unseen_tab_badge',
      switchId: 'unseenTabBadge',
    }),
  },
  {
    id: 'replyNotifications',
    tab: GENERAL,
    section: 'notifications',
    show: (ctx) => ctx.replyNotificationsAllowed,
    labelKey: 'com_nav_reply_notifications',
    Component: toggleControl({
      stateAtom: replyNotificationsAtom,
      localizationKey: 'com_nav_reply_notifications',
      switchId: 'replyNotifications',
      /* The toggle click is the user gesture browsers require before asking for
         desktop-notification permission. */
      onCheckedChange: (value) => {
        if (value) {
          requestReplyNotificationPermission();
        }
      },
    }),
  },
  {
    id: 'replyNotificationSound',
    tab: GENERAL,
    section: 'notifications',
    show: (ctx) => ctx.replyNotificationSoundAllowed,
    labelKey: 'com_nav_reply_notification_sound',
    Component: toggleControl({
      stateAtom: replyNotificationSoundAtom,
      localizationKey: 'com_nav_reply_notification_sound',
      switchId: 'replyNotificationSound',
      /* Browsers only let an audio output open behind a user gesture, and alerts fire while
         the tab is unfocused; this click is the gesture that unlocks it. */
      onCheckedChange: (value) => {
        if (value) {
          unlockReplyNotificationSound();
        }
      },
    }),
  },
  // General · Accessibility
  {
    id: 'keepScreenAwake',
    tab: GENERAL,
    section: 'accessibility',
    labelKey: 'com_nav_keep_screen_awake',
    Component: toggleControl({
      stateAtom: store.keepScreenAwake,
      localizationKey: 'com_nav_keep_screen_awake',
      switchId: 'keepScreenAwake',
    }),
  },
  // General · Admin
  {
    id: 'adminPanel',
    tab: GENERAL,
    section: 'admin',
    labelKey: 'com_ui_admin_panel',
    keywords: ['admin', 'panel', 'dashboard'],
    Component: AdminPanel,
    show: (ctx) => ctx.adminPanelURL !== '',
  },

  // Chat · Sending
  {
    id: 'enterToSend',
    tab: CHAT,
    section: 'sending',
    labelKey: 'com_nav_enter_to_send',
    keywords: ['return', 'newline'],
    Component: toggleControl({
      stateAtom: store.enterToSend,
      localizationKey: 'com_nav_enter_to_send',
      switchId: 'enterToSend',
      hoverCardText: 'com_nav_info_enter_to_send',
    }),
  },
  {
    id: 'duringRunDefaultAction',
    tab: CHAT,
    section: 'sending',
    labelKey: 'com_nav_during_run_action',
    keywords: ['steer', 'queue', 'interrupt', 'generating'],
    Component: DuringRunAction,
  },
  {
    id: 'saveDrafts',
    tab: CHAT,
    section: 'sending',
    labelKey: 'com_nav_save_drafts',
    Component: toggleControl({
      stateAtom: store.saveDrafts,
      localizationKey: 'com_nav_save_drafts',
      switchId: 'saveDrafts',
      hoverCardText: 'com_nav_info_save_draft',
    }),
  },
  {
    id: 'clientImageResize',
    tab: CHAT,
    section: 'sending',
    labelKey: 'com_nav_client_image_resize',
    keywords: ['image', 'resize', 'compress', 'upload', 'attachment', 'photo'],
    Component: ImageResize,
  },
  {
    id: 'pasteLongTextAsFile',
    tab: CHAT,
    section: 'sending',
    labelKey: 'com_nav_paste_long_text_as_file',
    keywords: ['paste', 'clipboard', 'attachment', 'file', 'text'],
    Component: toggleControl({
      stateAtom: store.pasteLongTextAsFile,
      localizationKey: 'com_nav_paste_long_text_as_file',
      switchId: 'pasteLongTextAsFile',
      hoverCardText: 'com_nav_info_paste_long_text_as_file',
    }),
  },
  // Chat · Commands
  {
    id: 'atCommand',
    tab: CHAT,
    section: 'commands',
    labelKey: 'com_nav_at_command_description',
    Component: toggleControl({
      stateAtom: store.atCommand,
      localizationKey: 'com_nav_at_command_description',
      switchId: 'atCommand',
    }),
  },
  {
    id: 'plusCommand',
    tab: CHAT,
    section: 'commands',
    labelKey: 'com_nav_plus_command_description',
    show: (ctx) => ctx.hasMultiConvo,
    Component: toggleControl({
      stateAtom: store.plusCommand,
      localizationKey: 'com_nav_plus_command_description',
      switchId: 'plusCommand',
    }),
  },
  {
    id: 'slashCommand',
    tab: CHAT,
    section: 'commands',
    labelKey: 'com_nav_slash_command_description',
    show: (ctx) => ctx.hasPrompts,
    Component: toggleControl({
      stateAtom: store.slashCommand,
      localizationKey: 'com_nav_slash_command_description',
      switchId: 'slashCommand',
    }),
  },
  // Chat · Messages
  {
    id: 'enableUserMsgMarkdown',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_user_msg_markdown',
    Component: toggleControl({
      stateAtom: store.enableUserMsgMarkdown,
      localizationKey: 'com_nav_user_msg_markdown',
      switchId: 'enableUserMsgMarkdown',
    }),
  },
  {
    id: 'collapseLongUserMessages',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_collapse_user_messages',
    keywords: ['collapse', 'expand', 'long', 'user', 'message', 'truncate', 'show', 'more'],
    Component: toggleControl({
      stateAtom: store.collapseLongUserMessages,
      localizationKey: 'com_nav_collapse_user_messages',
      switchId: 'collapseLongUserMessages',
      hoverCardText: 'com_nav_info_collapse_user_messages',
    }),
  },
  {
    id: 'latexParsing',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_latex_parsing',
    Component: toggleControl({
      stateAtom: store.LaTeXParsing,
      localizationKey: 'com_nav_latex_parsing',
      switchId: 'latexParsing',
      hoverCardText: 'com_nav_info_latex_parsing',
    }),
  },
  {
    id: 'showThinking',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_show_thinking',
    Component: toggleControl({
      stateAtom: showThinkingAtom,
      localizationKey: 'com_nav_show_thinking',
      switchId: 'showThinking',
    }),
  },
  {
    id: 'smoothStreaming',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_smooth_streaming',
    keywords: ['smooth', 'streaming', 'fade', 'animation', 'animate'],
    Component: toggleControl({
      stateAtom: smoothStreamingAtom,
      localizationKey: 'com_nav_smooth_streaming',
      switchId: 'smoothStreaming',
    }),
  },
  {
    id: 'copyRichText',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_copy_rich_text',
    keywords: ['copy', 'clipboard', 'rich', 'html', 'format', 'markdown', 'paste'],
    Component: toggleControl({
      stateAtom: store.copyRichText,
      localizationKey: 'com_nav_copy_rich_text',
      switchId: 'copyRichText',
      hoverCardText: 'com_nav_info_copy_rich_text',
    }),
  },
  {
    id: 'autoExpandTools',
    tab: CHAT,
    section: 'messages',
    labelKey: 'com_nav_auto_expand_tools',
    Component: toggleControl({
      stateAtom: store.autoExpandTools,
      localizationKey: 'com_nav_auto_expand_tools',
      switchId: 'autoExpandTools',
    }),
  },
  // Chat · Conversations
  {
    id: 'newChatSwitchToHistory',
    tab: CHAT,
    section: 'conversations',
    labelKey: 'com_nav_new_chat_switch_to_history',
    Component: toggleControl({
      stateAtom: store.newChatSwitchToHistory,
      localizationKey: 'com_nav_new_chat_switch_to_history',
      switchId: 'newChatSwitchToHistory',
    }),
  },
  {
    id: 'autoScroll',
    tab: CHAT,
    section: 'conversations',
    labelKey: 'com_nav_auto_scroll',
    Component: toggleControl({
      stateAtom: autoScrollAtom,
      localizationKey: 'com_nav_auto_scroll',
      switchId: 'autoScroll',
    }),
  },
  {
    id: 'modularChat',
    tab: CHAT,
    section: 'conversations',
    labelKey: 'com_nav_modular_chat',
    Component: toggleControl({
      stateAtom: store.modularChat,
      localizationKey: 'com_nav_modular_chat',
      switchId: 'modularChat',
    }),
  },
  {
    id: 'defaultTemporaryChat',
    tab: CHAT,
    section: 'conversations',
    labelKey: 'com_nav_default_temporary_chat',
    Component: toggleControl({
      stateAtom: store.defaultTemporaryChat,
      localizationKey: 'com_nav_default_temporary_chat',
      switchId: 'defaultTemporaryChat',
      hoverCardText: 'com_nav_info_default_temporary_chat',
    }),
  },
  {
    id: 'forkSettings',
    tab: CHAT,
    section: 'conversations',
    labelKey: 'com_ui_fork_default',
    keywords: ['fork', 'branch', 'split'],
    Component: ForkSettings,
  },
  // Chat · Prompts
  {
    id: 'alwaysMakeProd',
    tab: CHAT,
    section: 'prompts',
    labelKey: 'com_nav_always_make_prod',
    show: (ctx) => ctx.hasPrompts,
    Component: toggleControl({
      stateAtom: store.alwaysMakeProd,
      localizationKey: 'com_nav_always_make_prod',
      switchId: 'alwaysMakeProd',
    }),
  },
  {
    id: 'autoSendPrompts',
    tab: CHAT,
    section: 'prompts',
    labelKey: 'com_nav_auto_send_prompts',
    show: (ctx) => ctx.hasPrompts,
    Component: toggleControl({
      stateAtom: store.autoSendPrompts,
      localizationKey: 'com_nav_auto_send_prompts',
      switchId: 'autoSendPrompts',
    }),
  },

  // Speech · Speech-to-text
  {
    id: 'speechToText',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_nav_speech_to_text',
    Component: SpeechToTextSwitch,
  },
  {
    id: 'engineSTT',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_ui_settings_label_engine_stt',
    Component: EngineSTTSetting,
  },
  {
    id: 'languageSTT',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_ui_settings_label_language_stt',
    Component: LanguageSTTDropdown,
  },
  {
    id: 'autoTranscribeAudio',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_nav_auto_transcribe_audio',
    Component: AutoTranscribeAudioSwitch,
  },
  {
    id: 'decibelValue',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_ui_settings_label_decibel',
    show: (ctx) => ctx.engineSTT === STTEndpoints.external,
    Component: DecibelSelector,
  },
  {
    id: 'autoSendText',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_nav_auto_send_text',
    Component: AutoSendTextSelector,
  },
  {
    id: 'speechInputPreset',
    tab: SPEECH,
    section: 'stt',
    labelKey: 'com_nav_speech_input_preset',
    keywords: ['conversation', 'voice', 'speech', 'input', 'preset'],
    Component: SpeechInputPresetSetting,
  },

  // Speech · Text-to-speech
  {
    id: 'textToSpeech',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_nav_text_to_speech',
    Component: TextToSpeechSwitch,
  },
  {
    id: 'engineTTS',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_ui_settings_label_engine_tts',
    Component: EngineTTSSetting,
  },
  {
    id: 'voice',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_ui_settings_label_voice',
    Component: VoiceDropdown,
  },
  {
    id: 'automaticPlayback',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_nav_automatic_playback',
    Component: AutomaticPlaybackSwitch,
  },
  {
    id: 'cloudBrowserVoices',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_nav_enable_cloud_browser_voice',
    show: (ctx) => ctx.engineTTS === TTSEndpoints.browser,
    Component: CloudBrowserVoicesSwitch,
  },
  {
    id: 'playbackRate',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_ui_settings_label_playback_rate',
    show: (ctx) => ctx.engineTTS === TTSEndpoints.external,
    Component: PlaybackRate,
  },
  {
    id: 'cacheTTS',
    tab: SPEECH,
    section: 'tts',
    labelKey: 'com_nav_enable_cache_tts',
    show: (ctx) => ctx.engineTTS === TTSEndpoints.external,
    Component: CacheTTSSwitch,
  },

  // Memories
  {
    id: 'referenceSavedMemories',
    tab: MEMORIES,
    section: 'memory',
    labelKey: 'com_ui_reference_saved_memories',
    keywords: ['memory', 'personalization'],
    show: (ctx) => ctx.hasMemoryOptOut,
    Component: MemoryToggle,
  },
  {
    id: 'savedMemories',
    tab: MEMORIES,
    section: 'saved',
    labelKey: 'com_ui_memories',
    keywords: ['memory', 'remember', 'saved', 'usage', 'personalization'],
    show: (ctx) => ctx.hasMemoryAccess,
    Component: SavedMemories,
  },
  // Data controls · Code execution
  {
    id: 'defaultStatefulWorkspace',
    tab: DATA,
    section: 'codeExecution',
    labelKey: 'com_ui_default_stateful_workspace',
    keywords: ['agent', 'code', 'environment', 'sandbox', 'stateful', 'workspace'],
    show: (ctx) => ctx.hasStatefulCodeSessions,
    Component: StatefulWorkspaceDefault,
  },
  {
    id: 'codeEnvironments',
    tab: DATA,
    section: 'codeExecution',
    labelKey: 'com_ui_code_environments',
    keywords: ['bridge', 'cli', 'code', 'environment', 'sandbox', 'vm', 'worker'],
    show: (ctx) => ctx.hasStatefulCodeSessions,
    Component: CodeEnvironments,
  },
  // Data controls · Your data
  {
    id: 'importConversations',
    tab: DATA,
    section: 'data',
    labelKey: 'com_ui_settings_label_import',
    Component: ImportConversations,
  },
  {
    id: 'sharedLinks',
    tab: DATA,
    section: 'data',
    labelKey: 'com_ui_settings_label_shared_links',
    Component: SharedLinks,
  },
  {
    id: 'manageFiles',
    tab: DATA,
    section: 'data',
    labelKey: 'com_ui_settings_label_manage_files',
    keywords: ['file', 'files', 'upload', 'uploads', 'storage', 'attachments'],
    Component: ManageFiles,
  },
  {
    id: 'archiveAllChats',
    tab: DATA,
    section: 'data',
    labelKey: 'com_ui_settings_label_archive_all_chats',
    keywords: ['archive', 'chats', 'conversations', 'bulk'],
    Component: ArchiveAllChats,
  },
  {
    id: 'analyticsConsent',
    tab: DATA,
    section: 'data',
    labelKey: 'com_ui_analytics_consent_setting',
    keywords: ['analytics', 'cookies', 'consent', 'tracking', 'privacy', 'google', 'gtm'],
    show: (ctx) => ctx.analyticsConfigured,
    Component: AnalyticsConsentToggle,
  },
  // Data controls · API keys
  {
    id: 'providerApiKeys',
    tab: DATA,
    section: 'apiKeys',
    labelKey: 'com_ui_settings_label_provider_api_keys',
    keywords: ['api', 'key', 'keys', 'provider', 'endpoint', 'credentials'],
    show: (ctx) => ctx.hasUserProvidedEndpoints,
    Component: ProviderKeys,
  },
  {
    id: 'agentApiKeys',
    tab: DATA,
    section: 'apiKeys',
    labelKey: 'com_ui_settings_label_agent_api_keys',
    show: (ctx) => ctx.hasRemoteAgents,
    Component: ApiKeys,
  },
  {
    id: 'revokeKeys',
    tab: DATA,
    section: 'apiKeys',
    labelKey: 'com_ui_settings_label_revoke_keys',
    Component: RevokeKeys,
  },
  // Langfuse
  {
    id: 'langfuseConnection',
    tab: SettingsTabValues.LANGFUSE,
    section: 'langfuse',
    labelKey: 'com_ui_langfuse_title',
    keywords: ['langfuse', 'observability', 'tracing', 'telemetry', 'traces'],
    show: (ctx) => ctx.langfuseConnectionAccess || ctx.langfusePromptSyncAccess === true,
    Component: LangfuseConnection,
  },
  // Data controls · Danger zone
  {
    id: 'deleteCache',
    tab: DATA,
    section: 'danger',
    labelKey: 'com_ui_settings_label_delete_cache',
    Component: DeleteCache,
  },
  {
    id: 'clearChats',
    tab: DATA,
    section: 'danger',
    labelKey: 'com_ui_settings_label_clear_chats',
    Component: ClearChats,
  },

  // Account · Profile
  {
    id: 'avatar',
    tab: ACCOUNT,
    section: 'profile',
    labelKey: 'com_ui_settings_label_avatar',
    Component: Avatar,
  },
  {
    id: 'displayName',
    tab: ACCOUNT,
    section: 'profile',
    labelKey: 'com_ui_display_name',
    show: (ctx) => ctx.allowNameChange,
    Component: DisplayName,
  },
  {
    id: 'changeEmail',
    tab: ACCOUNT,
    section: 'profile',
    labelKey: 'com_ui_settings_label_change_email',
    keywords: ['email', 'address', 'account'],
    show: (ctx) => ctx.isLocalProvider && ctx.emailEnabled && ctx.allowEmailChange,
    Component: ChangeEmail,
  },
  // Account · Security
  {
    id: 'twoFactor',
    tab: ACCOUNT,
    section: 'security',
    labelKey: 'com_ui_settings_label_2fa',
    show: (ctx) => ctx.isTwoFactorPolicyProvider,
    Component: EnableTwoFactorItem,
  },
  {
    id: 'backupCodes',
    tab: ACCOUNT,
    section: 'security',
    labelKey: 'com_ui_settings_label_backup_codes',
    show: (ctx) => ctx.isTwoFactorPolicyProvider && ctx.twoFactorEnabled,
    Component: BackupCodesItem,
  },
  {
    id: 'passkeys',
    tab: ACCOUNT,
    section: 'security',
    labelKey: 'com_ui_passkeys',
    keywords: ['passkey', 'webauthn', 'fido', 'security key', 'passwordless'],
    show: (ctx) => ctx.passkeyLoginEnabled,
    Component: Passkeys,
  },
  // Account · Connected accounts
  {
    id: 'discordApplications',
    tab: ACCOUNT,
    section: 'connections',
    labelKey: 'com_ui_discord_applications',
    keywords: ['discord', 'application', 'bot', 'guild', 'commands', 'server'],
    show: (ctx) => ctx.discordManagement === true,
    Component: DiscordSettings,
  },
  {
    id: 'slackWorkspaces',
    tab: ACCOUNT,
    section: 'connections',
    labelKey: 'com_ui_slack_workspaces_title',
    keywords: ['slack', 'workspace', 'organization', 'connect', 'disconnect'],
    Component: Workspaces,
  },
  {
    id: 'channelLinks',
    tab: ACCOUNT,
    section: 'connections',
    labelKey: 'com_ui_channel_link_personal',
    keywords: ['slack', 'discord', 'channel', 'identity', 'link', 'revoke'],
    Component: LinksSettings,
  },
  {
    id: 'eventConnections',
    tab: ACCOUNT,
    section: 'connections',
    labelKey: 'com_ui_events_connections_title',
    keywords: ['automations', 'events', 'github', 'linear', 'webhook', 'connect', 'disconnect'],
    show: (ctx) => ctx.hasEventConnections,
    Component: SettingsConnections,
  },
  {
    id: 'pullRequestAccount',
    tab: ACCOUNT,
    section: 'connections',
    labelKey: 'com_ui_settings_label_pull_request_account',
    keywords: ['github', 'gitlab', 'bitbucket', 'pull request', 'oauth', 'connect'],
    show: (ctx) => ctx.hasPullRequestConnect,
    Component: ConnectedAccounts,
  },
  // Account · Billing
  {
    id: 'tokenCredits',
    tab: ACCOUNT,
    section: 'billing',
    labelKey: 'com_ui_settings_label_credits',
    show: (ctx) => ctx.balanceEnabled,
    Component: TokenCredits,
  },
  {
    id: 'autoRefill',
    tab: ACCOUNT,
    section: 'billing',
    labelKey: 'com_ui_settings_label_auto_refill',
    show: (ctx) => ctx.balanceEnabled,
    Component: AutoRefill,
  },
  // Account · Danger zone
  {
    id: 'deleteAccount',
    tab: ACCOUNT,
    section: 'danger',
    labelKey: 'com_ui_settings_label_delete_account',
    show: (ctx) => ctx.allowAccountDeletion,
    Component: DeleteAccount,
  },

  // About
  {
    id: 'about',
    tab: ABOUT,
    section: 'about',
    labelKey: 'com_nav_setting_about',
    keywords: ['version', 'build', 'diagnostics'],
    show: (ctx) => ctx.aboutEnabled,
    Component: About,
  },
];
