/** Slack identities predate provider tags. A tagged row cannot authorize a Slack action. */
export const slackIdentityFilter = {
  'identity.provider': { $exists: false },
  'identity.applicationId': { $exists: false },
  'identity.guildId': { $exists: false },
};
