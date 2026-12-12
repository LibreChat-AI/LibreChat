import React, { forwardRef, memo, useId } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type t from 'librechat-data-provider';
import AgentContact, { resolveAgentContact } from './AgentContact';
import { getPlainDescription } from '~/components/ui/Description';
import OfficialAgentIcon from './OfficialAgentIcon';
import { cn, renderAgentAvatar } from '~/utils';
import AgentCategoryBadge from './Category';
import { useLocalize } from '~/hooks';

interface AgentCardProps {
  agent: t.Agent;
  onSelect: (agent: t.Agent) => void;
  /** True while this card's detail dialog is open. */
  expanded?: boolean;
  className?: string;
}

/** The list owns preview state so recycling a card cannot dismiss its dialog. */
const AgentCard = memo(
  forwardRef<HTMLButtonElement, AgentCardProps>(function AgentCard(
    { agent, onSelect, expanded = false, className = '' },
    ref,
  ) {
    const localize = useLocalize();
    const id = useId();
    const titleId = `${id}-title`;
    const descriptionId = `${id}-description`;
    const name = agent.name?.trim() || localize('com_ui_agent');
    /* Stripped rather than rendered: a card is a plain-text blurb. The detail
       dialog renders rich markup with its links and images intact. */
    const description =
      getPlainDescription(agent.description).trim() || localize('com_agents_description_empty');
    const contact = resolveAgentContact(agent);

    return (
      <article
        className={cn(
          'group rounded-theme-surface border-border-light bg-surface-card hover:border-border-medium hover:bg-surface-card-hover relative flex h-full min-h-[17.5rem] min-w-0 flex-col border p-5 transition-colors duration-150',
          className,
        )}
      >
        <button
          ref={ref}
          type="button"
          className="rounded-theme-surface focus-visible:ring-text-primary absolute inset-0 z-10 cursor-pointer border-0 bg-transparent p-0 text-start focus-visible:ring-2 focus-visible:outline-hidden focus-visible:ring-inset"
          aria-label={expanded ? name : undefined}
          aria-labelledby={expanded ? undefined : titleId}
          aria-describedby={expanded ? undefined : descriptionId}
          aria-haspopup="dialog"
          aria-expanded={expanded}
          onClick={() => onSelect(agent)}
        />

        <div className="pointer-events-none relative z-20 flex min-h-0 flex-1 flex-col">
          <div className="flex items-start justify-between gap-3">
            <div className="shrink-0">
              {renderAgentAvatar(agent, {
                size: 'sm',
                showBorder: false,
                className:
                  'rounded-full bg-surface-tertiary ring-1 ring-border-chrome transition-colors duration-150 group-hover:ring-border-chrome-medium',
              })}
            </div>
            {agent.category != null && agent.category !== '' && (
              <div className="max-w-[60%] min-w-0 shrink-0 text-end">
                <AgentCategoryBadge
                  category={agent.category}
                  className="group-hover:border-border-medium transition-colors duration-150 [&>span]:line-clamp-2"
                />
              </div>
            )}
          </div>

          <h2
            id={titleId}
            aria-label={name}
            className="text-text-primary mt-4 flex min-w-0 items-center gap-1.5 text-lg leading-6 font-semibold"
          >
            <span className="line-clamp-2 min-w-0 break-words">{name}</span>
            {agent.is_official === true && <OfficialAgentIcon className="pointer-events-auto" />}
          </h2>

          <p
            id={descriptionId}
            className="text-text-secondary mt-2 mb-5 line-clamp-3 text-sm leading-6 break-words"
          >
            {description}
          </p>

          <footer className="relative mt-auto flex min-w-0 items-end justify-between gap-3 pt-4">
            <span aria-hidden="true" className="bg-border-inset absolute inset-x-0 top-0 h-px" />
            {contact != null && (
              <div className="min-w-0 [&_a]:pointer-events-auto">
                <AgentContact
                  agent={agent}
                  compact
                  className="text-text-secondary [&_a]:text-text-primary max-w-full text-xs"
                />
              </div>
            )}
            <span className="text-text-primary ms-auto flex shrink-0 items-center gap-1 text-sm font-medium">
              {localize('com_agents_view_details')}
              <ArrowUpRight className="h-4 w-4" aria-hidden="true" />
            </span>
          </footer>
        </div>
      </article>
    );
  }),
);

export default AgentCard;
