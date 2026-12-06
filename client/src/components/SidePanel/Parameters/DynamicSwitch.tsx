import { useState } from 'react';
import { Label, Switch } from '@librechat/client';
import type { DynamicSettingProps } from 'librechat-data-provider';
import { TranslationKeys, useLocalize, useParameterEffects } from '~/hooks';
import { useChatContext } from '~/Providers';
import ParamInfo from './ParamInfo';
import { cn } from '~/utils';

function DynamicSwitch({
  label = '',
  settingKey,
  defaultValue,
  enumMappings,
  description = '',
  columnSpan,
  setOption,
  readonly = false,
  showDefault = false,
  labelCode = false,
  descriptionCode = false,
  conversation,
  inline = false,
}: DynamicSettingProps & {
  /** One line, the label leading and the switch trailing, for a layout that gives a
   *  switch a line rather than a slot. */
  inline?: boolean;
}) {
  const localize = useLocalize();
  const { preset } = useChatContext();
  const [inputValue, setInputValue] = useState<boolean>(!!(defaultValue as boolean | undefined));
  useParameterEffects({
    preset,
    settingKey,
    defaultValue,
    conversation,
    inputValue,
    setInputValue,
    preventDelayedUpdate: true,
  });

  // A routing default is already resolved; only map explicit values.
  const savedValue = conversation?.[settingKey];
  const effectiveValue = savedValue == null ? undefined : enumMappings?.[String(savedValue)];
  const selectedValue =
    typeof effectiveValue === 'boolean' ? effectiveValue : (savedValue ?? defaultValue);
  const routeIsForced =
    typeof enumMappings?.true === 'boolean' && enumMappings.true === enumMappings.false;

  const handleCheckedChange = (checked: boolean) => {
    setInputValue(checked);
    setOption(settingKey)(checked);
  };

  return (
    <div
      className={cn(
        'flex',
        !inline && 'flex-col items-center justify-start gap-6',
        !inline && (columnSpan != null ? `col-span-${columnSpan}` : 'col-span-full'),
      )}
    >
      <div
        className={
          inline
            ? 'flex min-h-6 w-full items-center justify-between gap-3'
            : 'grid h-full w-full content-between items-center gap-2'
        }
      >
        <div className="flex min-w-0 justify-between">
          <span className="flex items-center gap-1">
            <Label
              htmlFor={`${settingKey}-dynamic-switch`}
              className="text-start text-xs font-medium break-words"
            >
              {labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey}{' '}
              {showDefault && (
                <small className="high-contrast:opacity-100 opacity-40">
                  ({localize('com_endpoint_default')}:{' '}
                  {defaultValue != null ? localize('com_ui_on') : localize('com_ui_off')})
                </small>
              )}
            </Label>
            <ParamInfo description={description} descriptionCode={descriptionCode} />
          </span>
        </div>
        <Switch
          id={`${settingKey}-dynamic-switch`}
          checked={selectedValue}
          onCheckedChange={handleCheckedChange}
          disabled={readonly || routeIsForced}
          className="flex"
          aria-label={
            labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey
          }
        />
      </div>
    </div>
  );
}

export default DynamicSwitch;
