import { useId, useMemo, useState } from 'react';
import { Label, Radio, Dropdown } from '@librechat/client';
import { ComponentTypes, OptionTypes } from 'librechat-data-provider';
import type { DynamicSettingProps } from 'librechat-data-provider';
import { TranslationKeys, useLocalize, useParameterEffects } from '~/hooks';
import { useWorkspace } from '~/components/Workspace/presentation';
import { useChatContext } from '~/Providers';
import { isSegmentedChoice } from './groups';
import ParamInfo from './ParamInfo';
import { cn } from '~/utils';

/** The segment that stands for leaving the setting at its default. */
const UNSET = '__default__';

function DynamicDropdown({
  label = '',
  settingKey,
  defaultValue,
  description = '',
  columnSpan,
  setOption,
  optionType,
  options,
  items,
  // type: _type,
  readonly = false,
  showLabel = true,
  showDefault = false,
  labelCode = false,
  descriptionCode = false,
  placeholder = '',
  placeholderCode = false,
  enumMappings,
  conversation,
}: DynamicSettingProps) {
  const localize = useLocalize();
  const page = useWorkspace();
  const labelId = useId();
  const { preset } = useChatContext();
  const [inputValue, setInputValue] = useState<string | null>(null);

  const selectedValue = useMemo(() => {
    if (optionType === OptionTypes.Custom) {
      // TODO: custom logic, add to payload but not to conversation
      return inputValue;
    }

    return conversation?.[settingKey] ?? defaultValue;
  }, [conversation, defaultValue, optionType, settingKey, inputValue]);

  const handleChange = (value: string) => {
    if (segmented && value === UNSET) {
      /* The default is no value at all, so picking it clears the setting. Both setters
         behind this (the chat's and the agent form's) store `undefined` as unset; the
         shared setter type just does not name it. */
      (setOption(settingKey) as unknown as (value: undefined) => void)(undefined);
      return;
    }
    if (optionType === OptionTypes.Custom) {
      // TODO: custom logic, add to payload but not to conversation
      setInputValue(value);
      return;
    }
    setOption(settingKey)(value);
  };

  useParameterEffects({
    preset,
    settingKey,
    defaultValue,
    conversation,
    inputValue,
    setInputValue,
    preventDelayedUpdate: true,
  });

  /* A handful of named choices reads better as one row of segments than behind a menu:
     every option is visible and one click away. The unset default leads when there is one. */
  const segmented = isSegmentedChoice({
    component: ComponentTypes.Dropdown,
    options,
    enumMappings,
  });

  const dropdownOptions = useMemo(
    () =>
      items?.map((item) => {
        const value = String(item.value ?? '');
        return { value, label: item.label ?? value };
      }) ??
      options ??
      [],
    [items, options],
  );

  if (dropdownOptions.length === 0) {
    return null;
  }

  const labelText = labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey;
  const placeholderText = placeholderCode
    ? (localize(placeholder as TranslationKeys) ?? placeholder)
    : placeholder;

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
              <Label id={labelId} className="text-start text-xs font-medium">
                {labelText}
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
        {segmented ? (
          <Radio
            tone={page ? 'raised' : 'default'}
            wrap={page}
            aria-labelledby={labelId}
            fullWidth={true}
            disabled={readonly}
            value={selectedValue == null || selectedValue === '' ? UNSET : String(selectedValue)}
            onChange={handleChange}
            options={[
              ...(defaultValue == null ? [{ value: UNSET, label: placeholderText }] : []),
              ...dropdownOptions.map((option) => {
                const value = typeof option === 'string' ? option : String(option.value ?? '');
                const fallbackLabel = typeof option === 'string' ? option : (option.label ?? value);
                const key = enumMappings?.[value];
                return {
                  value,
                  label:
                    key != null
                      ? (localize(key as TranslationKeys) ?? fallbackLabel)
                      : fallbackLabel,
                };
              }),
            ]}
          />
        ) : (
          <Dropdown
            variant="field"
            testId="select-dropdown-button"
            aria-labelledby={showLabel === true ? labelId : undefined}
            ariaLabel={showLabel === true ? undefined : labelText}
            disabled={readonly}
            value={selectedValue ?? ''}
            onChange={handleChange}
            options={dropdownOptions}
            searchable={dropdownOptions.length > 10}
            searchPlaceholder={localize('com_ui_search')}
            searchEmptyText={localize('com_ui_no_results_found')}
            placeholder={placeholderText}
          />
        )}
      </div>
    </div>
  );
}

export default DynamicDropdown;
