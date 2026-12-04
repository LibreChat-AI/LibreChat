import { createContext, useContext } from 'react';

/** App-wide preferences the prompts feature reads but does not own. The host that renders a
 *  prompt editor supplies them, so the feature never reaches for the app store. */
export interface PromptsHost {
  /** Whether a new version is made the production one as soon as it is saved. */
  alwaysMakeProd: boolean;
}

/** Defaults match the stored preferences' own defaults. */
export const PromptsHostContext = createContext<PromptsHost>({ alwaysMakeProd: true });

export const usePromptsHost = () => useContext(PromptsHostContext);
