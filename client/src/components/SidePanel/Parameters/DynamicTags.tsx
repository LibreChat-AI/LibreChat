import { useState, useMemo, useCallback, useRef } from 'react';
import { Label, Input, Tag, useToastContext } from '@librechat/client';
import type { DynamicSettingProps } from 'librechat-data-provider';
import { TranslationKeys, useLocalize, useParameterEffects } from '~/hooks';
import { useChatContext } from '~/Providers';
import ParamInfo from './ParamInfo';
import { cn } from '~/utils';

function DynamicTags({
  label = '',
  settingKey,
  defaultValue = [],
  description = '',
  columnSpan,
  setOption,
  placeholder = '',
  readonly = false,
  showDefault = false,
  labelCode = false,
  descriptionCode = false,
  placeholderCode = false,
  conversation,
  minTags,
  maxTags,
  compact = false,
}: DynamicSettingProps & {
  /** The height of the fields it sits beside while empty, growing only once it holds
   *  values, for a row that lines several fields up. */
  compact?: boolean;
}) {
  const localize = useLocalize();
  const { preset } = useChatContext();
  const { showToast } = useToastContext();
  const inputRef = useRef<HTMLInputElement>(null);
  const [tagText, setTagText] = useState<string>('');
  const [tags, setTags] = useState<string[] | undefined>(
    (defaultValue as string[] | undefined) ?? [],
  );

  const updateState = useCallback(
    (update: string[]) => {
      setTags(update);
      setOption(settingKey)(update);
    },
    [setOption, settingKey],
  );

  const onTagClick = useCallback(() => {
    if (inputRef.current) {
      inputRef.current.focus();
    }
  }, [inputRef]);

  const currentValue = conversation?.[settingKey];
  const currentTags = useMemo(() => {
    return currentValue ?? defaultValue ?? [];
  }, [currentValue, defaultValue]);

  const onTagRemove = useCallback(
    (indexToRemove: number) => {
      if (!currentTags) {
        return;
      }

      if (minTags != null && currentTags.length <= minTags) {
        showToast({
          message: localize('com_ui_min_tags', { 0: minTags + '' }),
          status: 'warning',
        });
        return;
      }
      const update = currentTags.filter((_, index) => index !== indexToRemove);
      updateState(update);
    },
    [localize, minTags, currentTags, showToast, updateState],
  );

  const onTagAdd = useCallback(() => {
    if (!tagText) {
      return;
    }

    let update = [...(currentTags ?? []), tagText];
    if (maxTags != null && update.length > maxTags) {
      showToast({
        message: localize('com_ui_max_tags', { 0: maxTags + '' }),
        status: 'warning',
      });
      update = update.slice(-maxTags);
    }
    updateState(update);
    setTagText('');
  }, [tagText, currentTags, updateState, maxTags, showToast, localize]);

  useParameterEffects({
    preset,
    settingKey,
    defaultValue: typeof defaultValue === 'undefined' ? [] : defaultValue,
    inputValue: tags,
    setInputValue: setTags,
    preventDelayedUpdate: true,
    conversation,
  });

  return (
    <div
      className={`flex flex-col items-center justify-start gap-6 ${
        columnSpan != null ? `col-span-${columnSpan}` : 'col-span-full'
      }`}
    >
      <div className="grid h-full w-full content-between items-center gap-2">
        <div className="flex w-full justify-between">
          <span className="flex items-center gap-1">
            <Label
              htmlFor={`${settingKey}-dynamic-input`}
              className="text-start text-xs font-medium"
            >
              {labelCode ? (localize(label as TranslationKeys) ?? label) : label || settingKey}{' '}
              {showDefault && (
                <small className="high-contrast:opacity-100 opacity-40">
                  (
                  {typeof defaultValue === 'undefined' || !(defaultValue as string).length
                    ? localize('com_endpoint_default_blank')
                    : `${localize('com_endpoint_default')}: ${defaultValue}`}
                  )
                </small>
              )}
            </Label>
            <ParamInfo description={description} descriptionCode={descriptionCode} />
          </span>
        </div>
        <div>
          <div className="border-border-light bg-surface-secondary flex flex-wrap rounded-lg border break-all">
            {currentTags && currentTags.length > 0 && (
              <div className={cn('flex w-full gap-1 p-1', compact && 'flex-wrap')}>
                {currentTags.map((tag: string, index: number) => (
                  <Tag
                    key={`${tag}-${index}`}
                    label={tag}
                    onClick={onTagClick}
                    onRemove={() => {
                      onTagRemove(index);
                      if (inputRef.current) {
                        inputRef.current.focus();
                      }
                    }}
                  />
                ))}
              </div>
            )}
            <Input
              ref={inputRef}
              id={`${settingKey}-dynamic-input`}
              disabled={readonly}
              value={tagText}
              onKeyDown={(e) => {
                if (!currentTags) {
                  return;
                }
                if (e.key === 'Backspace' && !tagText) {
                  onTagRemove(currentTags.length - 1);
                }
                // Ignore the Enter that commits an IME composition (see useTextarea.ts).
                if (e.key === 'Enter' && !(e.nativeEvent.isComposing || e.keyCode === 229)) {
                  onTagAdd();
                }
              }}
              onChange={(e) => setTagText(e.target.value)}
              placeholder={
                placeholderCode
                  ? (localize(placeholder as TranslationKeys) ?? placeholder)
                  : placeholder
              }
              className={cn(
                'bg-surface-secondary flex border-none px-3 py-2',
                compact ? 'h-8.5 max-h-8.5' : 'h-9 max-h-9',
              )}
            />
          </div>
        </div>
      </div>
    </div>
  );
}

export default DynamicTags;
