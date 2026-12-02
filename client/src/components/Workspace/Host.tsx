import { useForm } from 'react-hook-form';
import { ChatProvider } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import type { ChatFormValues } from '~/common';
import { ChatFormProvider } from '~/Providers';

/** Features such as prompt previews and builders retain the same host contract as a side panel. */
export default function WorkspaceHost({ children }: { children: ReactNode }) {
  const form = useForm<ChatFormValues>({ defaultValues: { text: '' } });
  return (
    <ChatFormProvider {...form}>
      <ChatProvider index={0}>{children}</ChatProvider>
    </ChatFormProvider>
  );
}
