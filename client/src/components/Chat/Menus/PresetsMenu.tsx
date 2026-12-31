import { useRef, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Trans } from 'react-i18next';
import { BookCopy } from 'lucide-react';
import { presetFamily } from '@librechat/chat/react';
import { tConvoUpdateSchema } from 'librechat-data-provider';
import {
  Button,
  Popover,
  OGDialog,
  TooltipAnchor,
  OGDialogTitle,
  PopoverPortal,
  PopoverAnchor,
  PopoverContent,
  PopoverTrigger,
  OGDialogHeader,
  OGDialogContent,
} from '@librechat/client';
import type { TPreset } from 'librechat-data-provider';
import type { RefObject } from 'react';
import { SaveAsPresetDialog } from '~/components/Endpoints';
import { EditPresetDialog, PresetItems } from './Presets';
import { useLocalize, usePresets } from '~/hooks';
import { useChatContext } from '~/Providers';

function PresetsMenu({
  open,
  setOpen,
  overflow,
}: {
  open?: boolean;
  setOpen?: (open: boolean) => void;
  overflow?: RefObject<HTMLDivElement>;
} = {}) {
  const localize = useLocalize();
  const trigger = useRef<HTMLDivElement>(null);
  const presetsMenuTriggerRef = overflow ?? trigger;
  const [saveAsDialogOpen, setSaveAsDialogOpen] = useState(false);
  const [presetToSave, setPresetToSave] = useState<TPreset | null>(null);
  const { conversation } = useChatContext();
  const {
    presetsQuery,
    onSetDefaultPreset,
    onFileSelected,
    onSelectPreset,
    onChangePreset,
    clearAllPresets,
    onDeletePreset,
    submitPreset,
    exportPreset,
    showDeleteDialog,
    setShowDeleteDialog,
    presetToDelete,
    confirmDeletePreset,
  } = usePresets();
  const presetToEdit = useAtomValue(presetFamily(0));

  const openSaveAsDialog = () => {
    if (!conversation) {
      return;
    }
    setPresetToSave(tConvoUpdateSchema.parse({ ...conversation }) as TPreset);
    setSaveAsDialogOpen(true);
  };

  const handleDeleteDialogChange = (open: boolean) => {
    setShowDeleteDialog(open);
    if (!open && presetsMenuTriggerRef.current) {
      setTimeout(() => {
        presetsMenuTriggerRef.current?.focus();
      }, 0);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      {overflow ? (
        <PopoverAnchor virtualRef={overflow} />
      ) : (
        <PopoverTrigger asChild>
          <TooltipAnchor
            ref={presetsMenuTriggerRef}
            description={localize('com_endpoint_examples')}
            render={
              <Button
                size="icon"
                variant="header-action"
                tabIndex={0}
                id="presets-button"
                data-testid="presets-button"
                aria-label={localize('com_endpoint_examples')}
                className="size-9 shrink-0"
              >
                <BookCopy className="size-4" aria-hidden="true" />
              </Button>
            }
          ></TooltipAnchor>
        </PopoverTrigger>
      )}
      <PopoverPortal>
        <PopoverContent
          onCloseAutoFocus={
            overflow
              ? (event) => {
                  event.preventDefault();
                  overflow.current?.focus({ preventScroll: true });
                }
              : undefined
          }
          side="bottom"
          align="center"
          sideOffset={8}
          collisionPadding={16}
          aria-label={localize('com_endpoint_examples')}
          className="max-h-[min(30.9375rem,80vh)] max-w-(--radix-popover-content-available-width) overflow-x-hidden md:min-w-[min(25rem,90vw)]"
        >
          <PresetItems
            presets={presetsQuery.data}
            onSetDefaultPreset={onSetDefaultPreset}
            onSelectPreset={onSelectPreset}
            onChangePreset={onChangePreset}
            onDeletePreset={onDeletePreset}
            clearAllPresets={clearAllPresets}
            onFileSelected={onFileSelected}
            onSaveAsPreset={conversation ? openSaveAsDialog : undefined}
          />
        </PopoverContent>
      </PopoverPortal>
      {presetToSave && (
        <SaveAsPresetDialog
          open={saveAsDialogOpen}
          triggerRef={presetsMenuTriggerRef}
          onOpenChange={setSaveAsDialogOpen}
          preset={presetToSave}
        />
      )}
      {presetToEdit && (
        <EditPresetDialog
          submitPreset={submitPreset}
          exportPreset={exportPreset}
          triggerRef={presetsMenuTriggerRef}
        />
      )}
      {presetToDelete && (
        <OGDialog open={showDeleteDialog} onOpenChange={handleDeleteDialogChange}>
          <OGDialogContent
            title={localize('com_endpoint_preset_delete_confirm')}
            className="w-11/12 max-w-md"
            showCloseButton={false}
          >
            <OGDialogHeader>
              <OGDialogTitle>{localize('com_ui_delete_preset')}</OGDialogTitle>
            </OGDialogHeader>
            <div className="w-full truncate">
              <Trans
                i18nKey="com_ui_delete_confirm_strong"
                values={{ title: presetToDelete.title }}
                components={{ strong: <strong /> }}
              />
            </div>
            <div className="flex justify-end gap-2 pt-4">
              <Button
                aria-label="cancel"
                variant="outline"
                onClick={() => handleDeleteDialogChange(false)}
              >
                {localize('com_ui_cancel')}
              </Button>
              <Button variant="destructive" onClick={confirmDeletePreset}>
                {localize('com_ui_delete')}
              </Button>
            </div>
          </OGDialogContent>
        </OGDialog>
      )}
    </Popover>
  );
}

export default PresetsMenu;
