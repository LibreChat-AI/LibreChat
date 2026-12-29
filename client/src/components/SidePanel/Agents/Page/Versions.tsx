import { useId, useLayoutEffect, useRef, useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { PanelRightClose, PanelRightOpen } from 'lucide';
import {
  Button,
  MorphIcon,
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
  disclosureChevronVariants,
} from '@librechat/client';
import VersionPanel from '~/components/SidePanel/Agents/Version/VersionPanel';
import { useLocalize } from '~/hooks';

export interface History {
  /** The id of the pane beside the form. */
  paneId: string;
  open: boolean;
  onToggle: () => void;
}

/** The version the agent is at, which opens its history: in the pane beside the form where the
 *  page has room for one, and below this row where it has not. The stylesheet shows one of the two. */
export default function Versions({
  version,
  history,
  split,
}: {
  version?: number;
  history: History;
  /** Whether the page is in two columns, which decides where on it this row stands. */
  split: boolean;
}) {
  const localize = useLocalize();
  const id = useId();
  const [unfolded, setUnfolded] = useState(false);
  const toggle = useRef<HTMLButtonElement>(null);
  const { open, paneId, onToggle } = history;
  /* The pane takes width from the form, which can turn it into one column and move this row a
     long way down the page. Whoever pressed it keeps it in sight. */
  useLayoutEffect(() => {
    const button = toggle.current;
    if (button != null && document.activeElement === button) {
      button.scrollIntoView?.({ block: 'nearest' });
    }
  }, [open, split]);

  const numbered = typeof version === 'number' && version > 0;
  const label = numbered
    ? localize('com_agents_editor_version', { 0: version })
    : localize('com_ui_agent_version_history');
  /* Without a number the button already says what the row is called. */
  const named = (key: string) => (numbered ? `${id} ${id}-${key}` : `${id}-${key}`);
  const text = (key: string) => (
    <span id={`${id}-${key}`} className="truncate">
      {label}
    </span>
  );

  return (
    <Collapsible open={unfolded} onOpenChange={setUnfolded}>
      <div className="flex min-h-9 items-center justify-between gap-4">
        <h3 id={id} className="text-text-primary min-w-0 truncate text-sm font-medium">
          {localize('com_ui_agent_version_history')}
        </h3>
        <div data-agent-versions="pane" className="shrink-0">
          <Button
            ref={toggle}
            type="button"
            variant="outline-toggle"
            size="sm"
            aria-labelledby={named('pane')}
            aria-expanded={open}
            aria-controls={paneId}
            onClick={onToggle}
          >
            {text('pane')}
            <MorphIcon icon={open ? PanelRightClose : PanelRightOpen} className="size-4" />
          </Button>
        </div>
        <div data-agent-versions="inline" className="shrink-0">
          <CollapsibleTrigger asChild>
            <Button
              type="button"
              variant="outline-toggle"
              size="sm"
              aria-labelledby={named('inline')}
            >
              {text('inline')}
              <ChevronDown
                className={disclosureChevronVariants({ expanded: unfolded, className: 'size-4' })}
                aria-hidden="true"
              />
            </Button>
          </CollapsibleTrigger>
        </div>
      </div>
      <div data-agent-versions="inline">
        <CollapsibleContent motion="height">
          <div className="pt-3">
            <VersionPanel />
          </div>
        </CollapsibleContent>
      </div>
    </Collapsible>
  );
}
