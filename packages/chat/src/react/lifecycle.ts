import { createContext, useContext } from 'react';
import type { Context, Provider } from 'react';
import type { ChatLifecycle } from '../core/lifecycle';

const Lifecycle: Context<ChatLifecycle | undefined> = createContext<ChatLifecycle | undefined>(
  undefined,
);

export const ChatLifecycleProvider: Provider<ChatLifecycle | undefined> = Lifecycle.Provider;
export const useChatLifecycle = (): ChatLifecycle | undefined => useContext(Lifecycle);

export function notifyLifecycle<T>(callback: ((event: T) => void) | undefined, event: T): void {
  try {
    callback?.(event);
  } catch (error) {
    console.error(error);
  }
}
