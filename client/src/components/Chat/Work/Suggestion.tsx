import { useAtomValue } from 'jotai';
import { Button } from '@librechat/client';
import { FixContext } from '@librechat/chat/components';
import { pendingQuotesByConvoId } from '@librechat/chat/react';
import type { ReactNode } from 'react';
import type { Command } from './work';
import { writerAtom, passage } from './quote';
import { useLocalize } from '~/hooks';

function Suggestion({ id, command }: { id: string; command: Command }) {
  const writer = useAtomValue(writerAtom);
  const quotes = useAtomValue(pendingQuotesByConvoId(id));
  const localize = useLocalize();
  if (writer?.id !== id) return null;
  const text = passage(command);
  if (!text || quotes.includes(text)) return null;
  return (
    <span className="shrink-0 max-md:order-last max-md:basis-full">
      <Button
        type="button"
        variant="outline"
        size="xs"
        shape="default"
        className="touch:min-h-11"
        onClick={() => writer.add(text, true)}
      >
        {localize('com_ui_work_fix')}
      </Button>
    </span>
  );
}

export function OfferFix({
  id,
  command,
  children,
}: {
  id: string;
  command?: Command;
  children: ReactNode;
}) {
  const offer =
    command?.failed && !command.recovered
      ? {
          conversationId: id,
          messageId: command.messageId,
          callId: command.id,
          action: <Suggestion id={id} command={command} />,
        }
      : null;
  return <FixContext.Provider value={offer}>{children}</FixContext.Provider>;
}
