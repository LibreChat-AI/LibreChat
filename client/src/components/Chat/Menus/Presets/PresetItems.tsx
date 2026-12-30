import { useCallback, useRef, useState } from 'react';
import { useRecoilValue } from 'recoil';
import * as Ariakit from '@ariakit/react';
import { Close } from '@radix-ui/react-popover';
import { Flipper, Flipped } from 'react-flip-toolkit';
import { BookCopy, FileUp, FileX2, Ellipsis } from 'lucide-react';
import { getEndpointField, getModelLabel } from 'librechat-data-provider';
import {
  EmptyState,
  Button,
  PinIcon,
  EditIcon,
  TrashIcon,
  DropdownPopup,
  TooltipAnchor,
  useTheme,
  useToastContext,
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@librechat/client';
import type { ChangeEvent, FC, RefCallback } from 'react';
import type { MenuItemProps } from '@librechat/client';
import type { TPreset } from 'librechat-data-provider';
import { ResolvedProviderIcon } from '~/components/Endpoints/ResolvedProviderIcon';
import { resolveProviderIcon } from '~/hooks/Endpoint';
import { useGetEndpointsQuery } from '~/data-provider';
import { getPresetTitle } from '~/utils';
import { MenuSeparator } from '../UI';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';
import store from '~/store';

const action = (
  <Button
    id="preset-options-button"
    variant="quiet"
    size="icon-sm"
    shape="theme"
    className="shrink-0"
  />
);

function PresetOptions({
  items,
  triggerRef,
}: {
  items: MenuItemProps[];
  triggerRef: RefCallback<HTMLElement>;
}) {
  const localize = useLocalize();
  const { resolvedMode, highContrast, themeDefinition } = useTheme();
  /** Named themes and legacy RGB palettes both supply a definition. */
  const defaultDark = resolvedMode === 'dark' && !highContrast && !themeDefinition;
  const [isOpen, setIsOpen] = useState(false);

  return (
    <DropdownPopup
      portal
      menuId="preset-options-menu"
      focusLoop
      /** Only the default dark palette shares its menu border with the panel underneath. */
      className={cn('z-[125]', defaultDark && '[--border-menu:var(--border-medium)]')}
      unmountOnHide
      isOpen={isOpen}
      setIsOpen={setIsOpen}
      trigger={
        <Ariakit.MenuButton
          ref={triggerRef}
          render={action}
          aria-label={localize('com_ui_more_options')}
        >
          <Ellipsis className="size-4" aria-hidden="true" />
        </Ariakit.MenuButton>
      }
      items={items}
    />
  );
}

const PresetItems: FC<{
  presets?: Array<TPreset | undefined>;
  onSetDefaultPreset: (preset: TPreset, remove?: boolean) => void;
  onSelectPreset: (preset: TPreset) => void;
  onChangePreset: (preset: TPreset) => void;
  onDeletePreset: (preset: TPreset) => void;
  clearAllPresets: () => void;
  onFileSelected: (jsonData: Record<string, unknown>) => void;
  onSaveAsPreset?: () => void;
}> = ({
  presets,
  onSetDefaultPreset,
  onSelectPreset,
  onChangePreset,
  onDeletePreset,
  clearAllPresets,
  onFileSelected,
  onSaveAsPreset,
}) => {
  const { data: endpointsConfig } = useGetEndpointsQuery();
  const defaultPreset = useRecoilValue(store.defaultPreset);
  const localize = useLocalize();
  const { showToast } = useToastContext();
  const hasPresets = (presets?.length ?? 0) > 0;
  const [isClearDialogOpen, setIsClearDialogOpen] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const triggerRef = useRef<HTMLElement | null>(null);
  const restoreFocus = useRef(false);
  /** React detaches the old trigger's ref before removing the focused element. */
  const bindTrigger = useCallback((node: HTMLElement | null) => {
    if (node == null) {
      restoreFocus.current = triggerRef.current === document.activeElement;
    } else if (restoreFocus.current) {
      restoreFocus.current = false;
      node.focus();
    }
    triggerRef.current = node;
  }, []);
  /** Radix restores focus to whatever held it when the dialog mounted, which by
   *  then is the menu's own focus trap rather than the item that opened it. */
  const clearInvokerRef = useRef<HTMLElement | null>(null);

  const handleImportChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    /** Cleared so re-picking the same file still fires a change event */
    event.target.value = '';
    if (!file) {
      return;
    }

    const reader = new FileReader();
    reader.onload = (e) => {
      try {
        onFileSelected(JSON.parse(e.target?.result as string));
      } catch {
        showToast({ message: localize('com_endpoint_preset_import_error'), status: 'error' });
      }
    };
    reader.readAsText(file);
  };

  const importLabel = localize('com_ui_import');
  const openPicker = () => importInputRef.current?.click();
  const menuItems: MenuItemProps[] = [
    {
      label: importLabel,
      onClick: openPicker,
      icon: <FileUp className="icon-sm text-text-primary" aria-hidden="true" />,
    },
    {
      label: localize('com_ui_clear_all'),
      onClick: () => {
        clearInvokerRef.current =
          document.activeElement instanceof HTMLElement ? document.activeElement : null;
        setIsClearDialogOpen(true);
      },
      icon: <FileX2 className="icon-sm" aria-hidden="true" />,
      className: 'text-text-destructive',
      ariaHasPopup: 'dialog' as const,
      hideOnClick: false,
    },
  ];

  return (
    <>
      <div className="border-border-light bg-surface-secondary flex min-w-[min(18.75rem,90vw)] items-center gap-2 border-b px-3 py-2 md:min-w-[min(25rem,90vw)] md:gap-3">
        <div className="min-w-0 flex-1">
          <p className="text-text-primary text-sm font-medium wrap-anywhere">
            {localize('com_endpoint_examples')}
          </p>
          {hasPresets && (
            <p className="text-text-secondary truncate text-xs">
              {defaultPreset?.presetId
                ? `${localize('com_endpoint_preset_default_item')} ${defaultPreset.title}`
                : localize('com_endpoint_preset_default_none')}
            </p>
          )}
        </div>
        {onSaveAsPreset && (
          <Button
            variant="outline"
            size="sm"
            type="button"
            className="h-auto min-h-9 max-w-[calc(50%-1rem)] wrap-anywhere whitespace-normal"
            onClick={onSaveAsPreset}
          >
            <span className="py-1">{localize('com_endpoint_save_as_preset')}</span>
          </Button>
        )}
        {hasPresets ? (
          <PresetOptions items={menuItems} triggerRef={bindTrigger} />
        ) : (
          <TooltipAnchor
            ref={bindTrigger}
            description={importLabel}
            aria-label={importLabel}
            render={action}
            onClick={openPicker}
          >
            <FileUp className="size-4" aria-hidden="true" />
          </TooltipAnchor>
        )}
      </div>

      <input
        ref={importInputRef}
        type="file"
        accept=".json"
        className="hidden"
        tabIndex={-1}
        onChange={handleImportChange}
      />

      <AlertDialog open={isClearDialogOpen} onOpenChange={setIsClearDialogOpen}>
        <AlertDialogContent
          /** The menu stays open behind the dialog (`hideOnClick: false`), so
           *  the item is still there to take focus back. */
          onCloseAutoFocus={(event) => {
            const saved = clearInvokerRef.current;
            clearInvokerRef.current = null;
            /** Confirming replaces the menu and its trigger with the Import button. */
            const invoker = saved?.isConnected === true ? saved : triggerRef.current;
            if (invoker == null) {
              return;
            }
            event.preventDefault();
            invoker.focus();
          }}
          className="w-11/12 max-w-md"
        >
          <AlertDialogHeader>
            <AlertDialogTitle>{localize('com_ui_clear_presets')}</AlertDialogTitle>
            <AlertDialogDescription>
              {localize('com_endpoint_presets_clear_warning')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{localize('com_ui_cancel')}</AlertDialogCancel>
            <AlertDialogAction
              onClick={clearAllPresets}
              className="bg-surface-destructive text-text-on-status hover:bg-surface-destructive-hover"
            >
              {localize('com_ui_clear')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      {presets && presets.length === 0 && (
        <EmptyState
          icon={BookCopy}
          title={localize('com_endpoint_no_presets')}
          description={localize('com_endpoint_no_presets_description')}
        />
      )}
      <Flipper
        flipKey={presets
          ?.map((preset) => preset?.presetId)
          .filter((p) => p)
          .join('.')}
      >
        {presets &&
          presets.length > 0 &&
          presets.map((preset, i) => {
            const presetId = preset?.presetId ?? '';
            if (!preset || !presetId) {
              return null;
            }

            const { provider, imageURL } = resolveProviderIcon({
              endpoint: preset.endpoint,
              endpointsConfig,
            });
            const modelLabels = getEndpointField(endpointsConfig, preset.endpoint, 'modelLabels');
            const pinLabel =
              defaultPreset?.presetId === presetId
                ? localize('com_ui_unpin')
                : localize('com_ui_pin');
            const presetTitle = getPresetTitle(
              preset,
              undefined,
              getModelLabel(modelLabels, preset.model),
            );

            return (
              <Close asChild key={`preset-${presetId}`}>
                <div key={`preset-${presetId}`}>
                  <Flipped flipId={presetId}>
                    <div className="group rounded-theme-control hover:bg-surface-hover m-1.5 flex items-center gap-2 px-3 py-1.5 text-sm">
                      <Button
                        variant="ghost"
                        shape="theme"
                        type="button"
                        className="h-auto min-w-0 flex-1 justify-start gap-1 p-2 text-start text-xs font-normal hover:bg-transparent focus-visible:ring-offset-0"
                        onClick={() => onSelectPreset(preset)}
                        aria-label={presetTitle}
                        data-testid={`preset-item-${presetId}`}
                      >
                        <ResolvedProviderIcon
                          provider={provider}
                          imageURL={imageURL}
                          size={20}
                          className="icon-md shrink-0"
                        />
                        <span className="truncate">{presetTitle}</span>
                      </Button>
                      <div className="flex items-center justify-end gap-1">
                        <div
                          className={cn(
                            'flex',
                            // opacity keeps buttons in the tab order; pointer-events-none while
                            // transparent so touch/pointer cannot hit invisible controls
                            defaultPreset?.presetId !== presetId &&
                              'sm:pointer-events-none sm:opacity-0 sm:transition-opacity sm:group-focus-within:pointer-events-auto sm:group-focus-within:opacity-100 sm:group-hover:pointer-events-auto sm:group-hover:opacity-100 sm:focus-within:pointer-events-auto sm:focus-within:opacity-100',
                          )}
                        >
                          <TooltipAnchor
                            description={pinLabel}
                            aria-label={pinLabel}
                            render={
                              <Button
                                variant="ghost"
                                shape="round"
                                className="text-text-tertiary hover:text-text-primary focus:text-text-primary m-0 h-full p-2"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onSetDefaultPreset(preset, defaultPreset?.presetId === presetId);
                                }}
                              >
                                <PinIcon unpin={defaultPreset?.presetId === presetId} />
                              </Button>
                            }
                          />
                        </div>
                        <div className="flex sm:pointer-events-none sm:opacity-0 sm:transition-opacity sm:group-focus-within:pointer-events-auto sm:group-focus-within:opacity-100 sm:group-hover:pointer-events-auto sm:group-hover:opacity-100 sm:focus-within:pointer-events-auto sm:focus-within:opacity-100">
                          <TooltipAnchor
                            description={localize('com_ui_edit')}
                            aria-label={localize('com_ui_edit')}
                            render={
                              <Button
                                variant="ghost"
                                shape="round"
                                className="text-text-tertiary focus:text-text-primary m-0 h-full p-2"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onChangePreset(preset);
                                }}
                              >
                                <EditIcon />
                              </Button>
                            }
                          />
                        </div>
                        <div className="flex sm:pointer-events-none sm:opacity-0 sm:transition-opacity sm:group-focus-within:pointer-events-auto sm:group-focus-within:opacity-100 sm:group-hover:pointer-events-auto sm:group-hover:opacity-100 sm:focus-within:pointer-events-auto sm:focus-within:opacity-100">
                          <TooltipAnchor
                            description={localize('com_ui_delete')}
                            aria-label={localize('com_ui_delete')}
                            render={
                              <Button
                                variant="ghost"
                                shape="round"
                                className="text-text-tertiary focus:text-text-primary m-0 h-full p-2"
                                onClick={(e) => {
                                  e.preventDefault();
                                  e.stopPropagation();
                                  onDeletePreset(preset);
                                }}
                              >
                                <TrashIcon />
                              </Button>
                            }
                          />
                        </div>
                      </div>
                    </div>
                  </Flipped>
                  {i !== presets.length - 1 && <MenuSeparator />}
                </div>
              </Close>
            );
          })}
      </Flipper>
    </>
  );
};

export default PresetItems;
