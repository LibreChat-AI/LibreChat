import { randomBytes } from 'node:crypto';

/**
 * Guild install and account linking share one OAuth callback. Their `state` values differ in the
 * first character, so a callback whose flow cookie expired or was lost still lands on the result
 * page of the flow that started it.
 */
export function discordOAuthState(flow: 'link' | 'install'): string {
  return (flow === 'link' ? 'L' : 'I') + randomBytes(32).toString('base64url').slice(1);
}

export function isDiscordLinkState(state: string): boolean {
  return state.startsWith('L');
}
