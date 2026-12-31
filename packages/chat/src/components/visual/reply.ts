import { createContext } from 'react';
import type { Context } from 'react';

/**
 * Whether this is the reply of a model. Only there does a visual that is a page of its own reach the
 * host. In what a person wrote, in a preview or in the output of a tool it is shown in words.
 */
export const ReplyContext: Context<boolean> = createContext(false);
