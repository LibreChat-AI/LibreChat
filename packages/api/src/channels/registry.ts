import type { ChannelLinkProvider, ProviderDescriptor } from 'librechat-data-provider';
import type { ChannelLinkAdapter } from './links/types';

/** What the API process registers for a channel provider; each provider adds its own members. */
export interface ApiChannels {
  /** The provider's account links in Settings; absent while the provider serves none. */
  readonly links?: ChannelLinkAdapter;
}

/** An API Channels registration, on the shared descriptor rather than a second registry. */
export type ApiChannelRegistration<
  Name extends string = ChannelLinkProvider,
  C extends ApiChannels = ApiChannels,
> = ProviderDescriptor<Name, never, C> & { readonly channels: C };
