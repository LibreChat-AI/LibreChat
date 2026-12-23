import { createContext, useContext } from 'react';

/**
 * Whether this deployment offers public links to the person, from the startup configuration.
 * The host supplies it, so the artifact screens read no app-wide state.
 */
export const PublicLinksContext = createContext(false);

export const usePublicLinksOffered = (): boolean => useContext(PublicLinksContext);
