import { createContext, useContext } from 'react';
type TShareContext = {
  isSharedConvo?: boolean;
  shareId?: string;
  /** The project whose members read the chat; `shareId` is then the shared chat's id there. */
  projectId?: string;
  /** Whether the link was published with a configured sender label. No conversation
   *  is in scope under a share link, so the header reads it here. */
  hasConfiguredSender?: boolean;
};

export const ShareContext = createContext<TShareContext>({} as TShareContext);
export const useShareContext = () => useContext(ShareContext);
