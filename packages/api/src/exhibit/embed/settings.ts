import { EXHIBITS_CONFIG_KEY, exhibitsConfigSchema } from 'librechat-data-provider';
import type { TExhibitsConfig } from 'librechat-data-provider';
import type { AppConfig } from '@librechat/data-schemas';

/** The settings, read from a configuration that may be from an earlier release. */
export const embedSettingsOf = (config: AppConfig | undefined): TExhibitsConfig['embeds'] =>
  exhibitsConfigSchema.shape.embeds.parse(config?.[EXHIBITS_CONFIG_KEY]?.embeds);
