import { useEffect, useState, useMemo, useCallback } from 'react';
import filenamify from 'filenamify';
import {
  Input,
  Label,
  Button,
  OGDialog,
  Checkbox,
  Dropdown,
  OGDialogTemplate,
} from '@librechat/client';
import type { TConversation } from 'librechat-data-provider';
import { useLocalize, useExportConversation } from '~/hooks';
import { normalizeExportFilename } from '~/utils';

const TYPE_OPTIONS = [
  { value: 'markdown', label: 'markdown (.md)' },
  { value: 'text', label: 'text (.txt)' },
  { value: 'json', label: 'json (.json)' },
  { value: 'csv', label: 'csv (.csv)' },
  { value: 'screenshot', label: 'screenshot (.png)' },
];

const DEFAULT_TYPE = 'markdown';

type Checked = boolean | 'indeterminate';

function ExportOption({
  id,
  label,
  supported = true,
  checked,
  onCheckedChange,
}: {
  id: string;
  label: string;
  supported?: boolean;
  checked: Checked;
  onCheckedChange: (checked: Checked) => void;
}) {
  const localize = useLocalize();
  const hintId = `${id}-hint`;
  return (
    <div className="flex w-full items-start gap-3">
      <Checkbox
        id={id}
        disabled={!supported}
        checked={checked}
        onCheckedChange={onCheckedChange}
        aria-labelledby={`${id}-label`}
        aria-describedby={supported ? undefined : hintId}
      />
      <div className="min-w-0">
        <Label id={`${id}-label`} htmlFor={id} className="text-sm leading-none font-medium">
          {label}
        </Label>
        {!supported && (
          <p id={hintId} className="text-text-secondary mt-1 text-xs">
            {localize('com_nav_not_supported')}
          </p>
        )}
      </div>
    </div>
  );
}

export default function ExportModal({
  open,
  onOpenChange,
  conversation,
  triggerRef,
  children,
}: {
  open: boolean;
  conversation: TConversation | null;
  onOpenChange: React.Dispatch<React.SetStateAction<boolean>>;
  triggerRef?: React.RefObject<HTMLButtonElement>;
  children?: React.ReactNode;
}) {
  const localize = useLocalize();

  const [filename, setFileName] = useState('');
  const [type, setType] = useState<string>(DEFAULT_TYPE);

  const [includeOptions, setIncludeOptions] = useState<Checked>(true);
  const [exportBranches, setExportBranches] = useState<Checked>(false);
  const [recursive, setRecursive] = useState<Checked>(true);

  useEffect(() => {
    if (!open && triggerRef && triggerRef.current) {
      triggerRef.current.focus();
    }
  }, [open, triggerRef]);

  useEffect(() => {
    setFileName(filenamify(String(conversation?.title ?? 'file')));
    setType(DEFAULT_TYPE);
    setIncludeOptions(true);
    setExportBranches(false);
    setRecursive(true);
  }, [conversation?.title, open]);

  const handleTypeChange = useCallback((newType: string) => {
    const branches = newType === 'json' || newType === 'csv';
    const options = newType !== 'csv' && newType !== 'screenshot';
    setExportBranches(branches);
    setIncludeOptions(options);
    setType(newType);
  }, []);

  const exportBranchesSupport = useMemo(() => type === 'json' || type === 'csv', [type]);
  const exportOptionsSupport = useMemo(() => type !== 'csv' && type !== 'screenshot', [type]);

  const { exportConversation } = useExportConversation({
    conversation,
    filename: normalizeExportFilename(filenamify(filename)),
    type,
    includeOptions,
    exportBranches,
    recursive,
  });

  return (
    <OGDialog open={open} onOpenChange={onOpenChange} triggerRef={triggerRef}>
      {children}
      <OGDialogTemplate
        title={localize('com_nav_export_conversation')}
        className="max-w-full sm:max-w-2xl"
        main={
          <div className="flex w-full flex-col items-center gap-6">
            <div className="grid w-full gap-6 sm:grid-cols-2">
              <div className="col-span-1 flex flex-col items-start justify-start gap-2">
                <Label variant="field" htmlFor="filename" className="text-start">
                  {localize('com_nav_export_filename')}
                </Label>
                <Input
                  id="filename"
                  value={filename}
                  onChange={(e) => setFileName(e.target.value || '')}
                  placeholder={localize('com_nav_export_filename_placeholder')}
                />
              </div>
              <div className="col-span-1 flex w-full flex-col items-start justify-start gap-2">
                <Label variant="field" htmlFor="type" className="text-start">
                  {localize('com_nav_export_type')}
                </Label>
                <Dropdown
                  value={type}
                  onChange={handleTypeChange}
                  options={TYPE_OPTIONS}
                  variant="field"
                  sizeClasses="z-50"
                  className="z-50 w-full"
                  triggerClassName="w-full"
                  sameWidth
                  portal={false}
                />
              </div>
            </div>
            <div className="grid w-full gap-4 sm:grid-cols-2 sm:gap-6">
              <ExportOption
                id="includeOptions"
                label={localize('com_nav_export_include_endpoint_options')}
                supported={exportOptionsSupport}
                checked={includeOptions}
                onCheckedChange={setIncludeOptions}
              />
              <ExportOption
                id="exportBranches"
                label={localize('com_nav_export_all_message_branches')}
                supported={exportBranchesSupport}
                checked={exportBranches}
                onCheckedChange={setExportBranches}
              />
              {type === 'json' ? (
                <ExportOption
                  id="recursive"
                  label={localize('com_nav_export_recursive')}
                  checked={recursive}
                  onCheckedChange={setRecursive}
                />
              ) : null}
            </div>
          </div>
        }
        buttons={
          <>
            <Button onClick={exportConversation} variant="submit">
              {localize('com_endpoint_export')}
            </Button>
          </>
        }
        selection={undefined}
      />
    </OGDialog>
  );
}
