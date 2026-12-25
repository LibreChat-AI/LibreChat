/** A process registers only the capabilities it owns. */
export interface ProviderDescriptor<Name extends string, Events = never, Channels = never> {
  readonly name: Name;
  readonly events?: Events;
  readonly channels?: Channels;
}
