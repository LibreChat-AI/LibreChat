import { useMemo, useState, useCallback } from 'react';
import { Label, ControlCombobox, useDialogDepth } from '@librechat/client';
import type { DynamicSettingProps } from 'librechat-data-provider';
import { TranslationKeys, useLocalize, useParameterEffects } from '~/hooks';
import { useChatContext } from '~/Providers';
import ParamInfo from './ParamInfo';
import { cn } from '~/utils';

function DynamicCombobox({
  label = '',
  settingKey,
  defaultValue,
  description = '',
  columnSpan,
  setOption,
  options: _options,
  items: _items,
  showLabel = true,
  showDefault = false,
  labelCode = false,
  descriptionCode = false,
  searchPlaceholderCode = false,
  selectPlaceholderCode = false,
  conversation,
  isCollapsed = false,
  SelectIcon = null,
  selectPlaceholder = '',
  searchPlaceholder = '',
}: DynamicSettingProps & { isCollapsed?: boolean; SelectIcon?: React.ReactNode }) {
  const localize = useLocalize();
  /** A modal dialog traps focus and pointer events inside itself, so a list portaled
   *  out of it cannot be opened or picked from; inside one it renders in place. */
  const inDialog = useDialogDepth() > 0;
  const { preset } = useChatContext();
  const [inputValue, setInputValue] = useState<string | null>(null);

  const selectedValue = useMemo(() => {
    return conversation?.[settingKey] ?? defaultValue;
  }, [conversation, defaultValue, settingKey]);

  const items = useMemo(() => {
    if (_items != null) {
      return _items;
    }
    return (_options ?? []).map((option) => ({
      label: option,
      value: option,
    }));
  }, [_options, _items]);

  const handleChange = useCallback(
    (value: string) => {
      setInputValue(value);
      setOption(settingKey)(value);
    },
    [setOption, settingKey],
  );

  useParameterEffects({
    preset,
    settingKey,
    defaultValue,
    conversation,
    inputValue,
    setInputValue,
    preventDelayedUpdate: true,
  });

  const options = items ?? _options ?? [];
  if (options.length === 0) {
    return null;
  }

  return (
    <div
      className={cn(
        'flex flex-col items-center justify-start gap-6',
        columnSpan != null ? `col-span-${columnSpan}` : 'col-span-full',
      )}
    >
      <div className="grid h-full w-full content-between items-center gap-2">
        {showLabel === true && (
          <div className="flex w-full justify-between">
            <span className="flex items-center gap-1">
              <Label
                htmlFor={`${settingKey}-dynamic-combobox`}
                className="text-start text-xs font-medium"
              >
                {labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey}
                {showDefault && (
                  <small className="high-contrast:opacity-100 opacity-40">
                    ({localize('com_endpoint_default')}: {defaultValue})
                  </small>
                )}
              </Label>
              <ParamInfo description={description} descriptionCode={descriptionCode} />
            </span>
          </div>
        )}
        <ControlCombobox
          displayValue={selectedValue}
          selectPlaceholder={
            selectPlaceholderCode === true
              ? localize(selectPlaceholder as TranslationKeys)
              : selectPlaceholder
          }
          searchPlaceholder={
            searchPlaceholderCode === true
              ? localize(searchPlaceholder as TranslationKeys)
              : searchPlaceholder
          }
          isCollapsed={isCollapsed}
          portal={!inDialog}
          ariaLabel={
            labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey
          }
          selectedValue={selectedValue ?? ''}
          setValue={handleChange}
          items={items}
          SelectIcon={SelectIcon}
        />
      </div>
    </div>
  );
}

export default DynamicCombobox;
