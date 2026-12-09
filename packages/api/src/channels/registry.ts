import type { ProviderDescriptor } from 'librechat-data-provider';

/** An API Channels registration, on the shared descriptor rather than a second registry. */
export type ApiChannelRegistration<Name extends string, C> = ProviderDescriptor<Name, never, C> & {
  readonly channels: C;
};
