import type { TMessage } from 'librechat-data-provider';
import MessageQuotes from './MessageQuotes';
import SkillPills from './SkillPills';

const Container = ({
  children,
  message,
}: {
  children: React.ReactNode;
  message?: TMessage;
}): React.ReactElement => (
  <div
    data-message-text
    className="flex min-h-[1.25rem] max-w-full min-w-0 flex-col items-start gap-3 overflow-visible [[data-message-text]+&]:mt-5"
    dir="auto"
  >
    {message?.isCreatedByUser === true && (
      <>
        <MessageQuotes quotes={message.quotes} />
        <SkillPills skills={message.alwaysAppliedSkills} source="always-apply" />
        <SkillPills skills={message.manualSkills} source="manual" />
      </>
    )}
    {children}
  </div>
);

export default Container;
