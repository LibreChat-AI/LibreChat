import type { TArtifactError } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';
import type { CapabilityUser } from '~/middleware/capabilities';

/** Who is asking, and the configuration that applies to them. */
export interface ArtifactCaller {
  user: CapabilityUser;
  config: AppConfig;
}

export type ArtifactFailed = { ok: false; error: TArtifactError['error'] };
export type ArtifactOutcome<T> = { ok: true; value: T } | ArtifactFailed;
