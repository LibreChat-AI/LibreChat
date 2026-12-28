import React from 'react';
import { Switch, useLocalize } from '@librechat/client';
import { IMAGE_WATERMARK_COLORS, IMAGE_WATERMARK_SIZES } from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkPosition,
  ImageWatermarkSize,
} from 'librechat-data-provider';
import type { TPublicImageWatermarkConfig, TSavedImageWatermark } from 'librechat-data-provider';
import type { WatermarkState } from './watermark';
import {
  buildWatermarkState,
  resolveWatermarkLanguageChoices,
  resolveWatermarkOptions,
} from './watermark';
import WatermarkPositionPicker from './WatermarkPositionPicker';

const COLOR_LABELS: Record<
  ImageWatermarkColor,
  | 'com_ui_watermark_color_black'
  | 'com_ui_watermark_color_black_transparent'
  | 'com_ui_watermark_color_white'
  | 'com_ui_watermark_color_white_transparent'
> = {
  black: 'com_ui_watermark_color_black',
  blackTransparent: 'com_ui_watermark_color_black_transparent',
  white: 'com_ui_watermark_color_white',
  whiteTransparent: 'com_ui_watermark_color_white_transparent',
};

const SIZE_LABELS: Record<
  ImageWatermarkSize,
  'com_ui_watermark_size_small' | 'com_ui_watermark_size_large'
> = {
  small: 'com_ui_watermark_size_small',
  large: 'com_ui_watermark_size_large',
};

const POSITION_LABELS: Record<
  ImageWatermarkPosition,
  | 'com_ui_watermark_position_top_left'
  | 'com_ui_watermark_position_top_right'
  | 'com_ui_watermark_position_bottom_left'
  | 'com_ui_watermark_position_bottom_right'
> = {
  'top-left': 'com_ui_watermark_position_top_left',
  'top-right': 'com_ui_watermark_position_top_right',
  'bottom-left': 'com_ui_watermark_position_bottom_left',
  'bottom-right': 'com_ui_watermark_position_bottom_right',
};

const LANGUAGE_LABELS: Record<string, string> = {
  en: 'com_nav_lang_english',
  nl: 'com_nav_lang_dutch',
  de: 'com_nav_lang_german',
  fr: 'com_nav_lang_french',
  es: 'com_nav_lang_spanish',
  it: 'com_nav_lang_italian',
  pt: 'com_nav_lang_portuguese',
  pl: 'com_nav_lang_polish',
  ru: 'com_nav_lang_russian',
  zh: 'com_nav_lang_chinese',
  ja: 'com_nav_lang_japanese',
  ko: 'com_nav_lang_korean',
  ar: 'com_nav_lang_arabic',
  tr: 'com_nav_lang_turkish',
  sv: 'com_nav_lang_swedish',
  da: 'com_nav_lang_danish',
  fi: 'com_nav_lang_finnish',
  cs: 'com_nav_lang_czech',
  hu: 'com_nav_lang_hungarian',
  uk: 'com_nav_lang_ukrainian',
  vi: 'com_nav_lang_vietnamese',
  th: 'com_nav_lang_thai',
  id: 'com_nav_lang_indonesia',
  hi: 'com_nav_lang_hindi',
};

type WatermarkControlsProps = {
  watermark?: TSavedImageWatermark | null;
  watermarkConfig?: TPublicImageWatermarkConfig | null;
  canEdit: boolean;
  uiLanguage?: string | null;
  onChange: (next: WatermarkState) => void;
};

export default function WatermarkControls({
  watermark,
  watermarkConfig,
  canEdit,
  uiLanguage,
  onChange,
}: WatermarkControlsProps): React.JSX.Element {
  const localize = useLocalize();
  const resolved = resolveWatermarkOptions(watermark, uiLanguage, watermarkConfig);
  const languages = resolveWatermarkLanguageChoices(watermarkConfig);
  const enabled = watermark?.enabled ?? watermarkConfig?.defaultEnabled !== false;

  const update = (partial: Partial<WatermarkState>) => {
    onChange(
      buildWatermarkState(
        partial.enabled ?? enabled,
        { ...resolved, ...partial },
        uiLanguage,
        watermarkConfig,
      ),
    );
  };

  return (
    <div className="flex flex-col gap-3" data-testid="watermark-controls">
      <h4 className="text-text-primary text-sm font-medium">
        {localize('com_ui_watermark_settings')}
      </h4>
      <div className="flex items-center justify-between gap-3">
        <span id="watermark-add-label" className="text-text-primary text-sm">
          {localize('com_ui_watermark_add')}
        </span>
        <Switch
          checked={enabled}
          disabled={!canEdit}
          onCheckedChange={(checked) => update({ enabled: checked })}
          aria-labelledby="watermark-add-label"
        />
      </div>
      {enabled && (
        <div
          className="rounded-theme-control bg-surface-secondary space-y-5 p-4"
          data-testid="watermark-options"
        >
          <WatermarkPositionPicker
            title={localize('com_ui_watermark_position')}
            titleId="watermark-position"
            value={resolved.position}
            disabled={!canEdit}
            onChange={(position) => update({ position })}
            labels={{
              'top-left': localize(POSITION_LABELS['top-left']),
              'top-right': localize(POSITION_LABELS['top-right']),
              'bottom-left': localize(POSITION_LABELS['bottom-left']),
              'bottom-right': localize(POSITION_LABELS['bottom-right']),
            }}
          />
          <fieldset disabled={!canEdit} className="flex flex-col gap-2">
            <legend className="text-text-primary text-sm font-medium">
              {localize('com_ui_watermark_color')}
            </legend>
            {IMAGE_WATERMARK_COLORS.map((color) => (
              <label key={color} className="text-text-secondary flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="watermark-color"
                  checked={resolved.color === color}
                  onChange={() => update({ color: color as ImageWatermarkColor })}
                />
                {localize(COLOR_LABELS[color])}
              </label>
            ))}
          </fieldset>
          <fieldset disabled={!canEdit} className="flex flex-col gap-2">
            <legend className="text-text-primary text-sm font-medium">
              {localize('com_ui_watermark_size')}
            </legend>
            {IMAGE_WATERMARK_SIZES.map((size) => (
              <label key={size} className="text-text-secondary flex items-center gap-2 text-sm">
                <input
                  type="radio"
                  name="watermark-size"
                  checked={resolved.size === size}
                  onChange={() => update({ size: size as ImageWatermarkSize })}
                />
                {localize(SIZE_LABELS[size])}
              </label>
            ))}
          </fieldset>
          {languages.length > 1 && (
            <fieldset disabled={!canEdit} className="flex flex-col gap-2">
              <legend className="text-text-primary text-sm font-medium">
                {localize('com_ui_watermark_language')}
              </legend>
              {languages.map((language) => (
                <label
                  key={language}
                  className="text-text-secondary flex items-center gap-2 text-sm"
                >
                  <input
                    type="radio"
                    name="watermark-language"
                    checked={resolved.language === language}
                    onChange={() => update({ language })}
                  />
                  {LANGUAGE_LABELS[language]
                    ? localize(LANGUAGE_LABELS[language])
                    : language.toUpperCase()}
                </label>
              ))}
            </fieldset>
          )}
        </div>
      )}
    </div>
  );
}
