/** Where the package of a plugin comes from, and so how it is updated. */
export interface PluginSource {
  type: 'github' | 'upload';
  /** `owner/name` on GitHub. */
  repository?: string;
  /** Branch, tag or commit the person named. */
  ref?: string;
  /** Folder of the package in the repository; empty for its root. */
  path?: string;
}

/** What `plugin.json` says about the package. */
export interface PluginInfo {
  name: string;
  displayName?: string;
  version?: string;
  description?: string;
  author?: { name?: string; email?: string; url?: string };
  homepage?: string;
  repository?: string;
  license?: string;
  privacyPolicyUrl?: string;
  termsOfServiceUrl?: string;
  keywords?: string[];
}

export interface PluginSkillInfo {
  name: string;
  title?: string;
  description: string;
  /** Folder of the skill in the package. */
  path: string;
  /** Tools the skill adds to the agent that uses it. */
  tools?: string[];
  alwaysApply?: boolean;
}

export interface PluginServerInfo {
  name: string;
  type: 'stdio' | 'streamable-http' | 'sse';
  /** Address of a remote server. */
  url?: string;
  /** Names of the headers it is sent, never their values. */
  headers?: string[];
  /** Command line of a local server. */
  command?: string;
}

export interface PluginHookInfo {
  event: string;
  matcher?: string;
  /** Command line or address. */
  action: string;
}

/** A part of the package that was left out or changed, with the reason. */
export interface PluginNotice {
  code: string;
  message: string;
  location?: string;
}

export interface PluginContents {
  info: PluginInfo;
  skills: PluginSkillInfo[];
  servers: PluginServerInfo[];
  hooks: PluginHookInfo[];
  notices: PluginNotice[];
}

/** One thing a person agrees to when they add a version: a server, a hook, a tool or a program. */
export interface PluginGrant {
  kind: 'server' | 'hook' | 'program' | 'tool' | 'always';
  name: string;
  value: string;
}

export type PluginErrorCode =
  | 'invalid_request'
  /** Not an address of a GitHub repository. */
  | 'invalid_source'
  | 'invalid_archive'
  | 'repository_not_found'
  | 'github_timeout'
  | 'github_unavailable'
  | 'github_rate_limited'
  /** There is no `plugin.json`, or none at the chosen place. */
  | 'plugin_not_found'
  | 'plugin_invalid'
  | 'plugin_too_large'
  /** An update has to be of the same plugin. */
  | 'plugin_name_changed'
  /** The files are not the ones that were shown before. */
  | 'package_changed'
  /** The person already has the highest number of plugins. */
  | 'plugin_limit'
  /** The person has not agreed to the contents of the current version. */
  | 'agreement_required'
  /** Somebody else updated the plugin meanwhile. */
  | 'version_conflict'
  | 'forbidden'
  | 'not_found'
  | 'server_error';

export interface PluginError {
  code: PluginErrorCode;
  /** The places in the package that are wrong. */
  notices?: PluginNotice[];
  /** When GitHub accepts requests again, in milliseconds. */
  retryAt?: number;
}

/** What a person reads before they add or update a plugin. Nothing is stored for it. */
export interface PluginPreview {
  type: 'preview';
  /** Sent back to add exactly these files. */
  checksum: string;
  commit?: string;
  source: PluginSource;
  size: number;
  fileCount: number;
  contents: PluginContents;
  /** The full text of each skill, by name. */
  texts: Record<string, string>;
  /** For an update: what the current version did not have. */
  added?: PluginGrant[];
  /** For an update: these are the files of the current version. */
  isCurrent?: boolean;
}

/** A plugin in an archive that holds several. */
export interface PluginChoice {
  /** Folder in the archive; empty for its root. */
  path: string;
  name: string;
}

export interface PluginChoices {
  type: 'choices';
  commit?: string;
  choices: PluginChoice[];
}

export interface PluginInstall {
  enabled: boolean;
  /** The version whose contents the person agreed to. */
  version: number;
}

export interface PluginEntry {
  id: string;
  name: string;
  displayName?: string;
  description?: string;
  source: PluginSource;
  /** Number of the current version. */
  version: number;
  commit?: string;
  /** What the package calls its version. */
  label?: string;
  counts: { skills: number; servers: number; hooks: number };
  isOwn: boolean;
  /** Who shared it. */
  owner?: string;
  /** The caller's access, as permission bits. */
  permissions: number;
  /** Absent until the person switched it on or off once. */
  install?: PluginInstall;
  /** The current version brings something the person has not agreed to; they keep the one before. */
  isWaiting: boolean;
  updatedAt: string;
}

export interface PluginDetail extends PluginEntry {
  contents: PluginContents;
  /** What waits for the person's agreement. */
  added: PluginGrant[];
}
