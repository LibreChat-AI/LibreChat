import type { Logger } from './types';

/**
 * What stays wrong until somebody changes a setting, such as a missing event subscription. Each is
 * written once for an installation and gateway start, and once more when it is over.
 */
export class LastingConditions {
  private readonly reasons = new Map<string, string>();

  constructor(private readonly log?: Logger) {}

  holds(condition: string, app: string, team: string, reason: string): void {
    const key = `${condition}:${app}:${team}`;
    if (this.reasons.get(key) === reason) return;
    this.reasons.set(key, reason);
    this.log?.warn(condition, { app, reason });
  }

  over(condition: string, app: string, team: string): void {
    if (this.reasons.delete(`${condition}:${app}:${team}`))
      this.log?.info(`${condition}_over`, { app });
  }
}
