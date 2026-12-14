import { useRef, useState } from 'react';
import { Plus } from 'lucide-react';
import {
  Label,
  Button,
  OGDialog,
  OGDialogTitle,
  OGDialogHeader,
  InfoHoverCard,
  OGDialogTrigger,
  OGDialogContent,
} from '@librechat/client';
import CreateKeyDialog from './CreateKeyDialog';
import { useLocalize } from '~/hooks';
import Admin from './Admin';
import List from './List';

export default function ApiKeys() {
  const localize = useLocalize();
  const [open, setOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement>(null);

  /** Without this, Radix focuses the first focusable element, the info hover card
   *  trigger, which opens its card on focus as soon as the dialog opens. */
  const handleOpenAutoFocus = (event: Event) => {
    event.preventDefault();
    contentRef.current?.focus();
  };

  return (
    <div className="flex flex-wrap items-center justify-between gap-2">
      <Label variant="row" id="agent-api-keys-label" className="w-auto min-w-0">
        {localize('com_ui_agent_api_keys')}
      </Label>
      <OGDialog open={open} onOpenChange={setOpen}>
        <OGDialogTrigger asChild>
          <Button variant="outline" aria-labelledby="agent-api-keys-label">
            {localize('com_ui_manage')}
          </Button>
        </OGDialogTrigger>
        <OGDialogContent
          focusOutline="hidden"
          ref={contentRef}
          tabIndex={-1}
          onOpenAutoFocus={handleOpenAutoFocus}
          className="w-11/12 max-w-2xl grid-cols-1"
          aria-describedby={undefined}
        >
          <OGDialogHeader className="space-y-0 pe-10 text-start">
            <div className="flex min-w-0 flex-wrap items-center gap-1.5">
              <OGDialogTitle className="min-w-0 wrap-anywhere">
                {localize('com_ui_agent_api_keys')}
              </OGDialogTitle>
              <InfoHoverCard text={localize('com_ui_api_keys_description')} />
            </div>
          </OGDialogHeader>
          <List onCreate={() => setCreateOpen(true)} />
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <Admin />
            <Button
              size="sm"
              className="ms-auto h-auto min-h-9 max-w-full text-center whitespace-normal"
              onClick={() => setCreateOpen(true)}
            >
              <Plus className="size-theme-icon shrink-0" aria-hidden="true" />
              <span className="py-1.5">{localize('com_ui_create_api_key')}</span>
            </Button>
          </div>
          <CreateKeyDialog open={createOpen} onOpenChange={setCreateOpen} />
        </OGDialogContent>
      </OGDialog>
    </div>
  );
}
