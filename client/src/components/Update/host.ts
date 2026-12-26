import { createContext } from 'react';

/** What the notice needs to know of the app around it. */
export interface UpdateHostValue {
  /** Absent while nobody is signed in. */
  userId?: string;
  /** The Save Drafts preference: whether a draft can be promised to stay. */
  saveDrafts: boolean;
}

export const UpdateHostContext = createContext<UpdateHostValue>({ saveDrafts: true });
