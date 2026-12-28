import React from 'react';
import { useLocalize } from '@librechat/client';
import {
  IMAGE_WATERMARK_COLORS,
  IMAGE_WATERMARK_OVERLAY_POSITIONS,
  IMAGE_WATERMARK_SIZES,
} from 'librechat-data-provider';
import type {
  ImageWatermarkColor,
  ImageWatermarkOverlayPosition,
  ImageWatermarkSize,
} from 'librechat-data-provider';
import type { TPublicImageWatermarkConfig, TSavedImageWatermark } from 'librechat-data-provider';
import type { WatermarkState } from './watermark';
import {
  buildWatermarkState,
  resolveWatermarkLanguageChoices,
  resolveWatermarkOptions,
} from './watermark';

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
  ImageWatermarkOverlayPosition,
  | 'com_ui_watermark_position_top_left'
  | 'com_ui_watermark_position_top_right'
  | 'com_ui_watermark_position_bottom_left'
  | 'com_ui_watermark_position_bottom_right'
> = {
  topLeft: 'com_ui_watermark_position_top_left',
  topRight: 'com_ui_watermark_position_top_right',
  bottomLeft: 'com_ui_watermark_position_bottom_left',
  bottomRight: 'com_ui_watermark_position_bottom_right',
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
    <div className="flex flex-col gap-3 p-3" data-testid="watermark-controls">
      <label className="text-text-primary flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={enabled}
          disabled={!canEdit}
          onChange={(event) => update({ enabled: event.target.checked })}
        />
        {localize('com_ui_watermark_add')}
      </label>
      <fieldset disabled={!canEdit || !enabled} className="flex flex-col gap-2">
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
      <fieldset disabled={!canEdit || !enabled} className="flex flex-col gap-2">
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
      <fieldset disabled={!canEdit || !enabled} className="flex flex-col gap-2">
        <legend className="text-text-primary text-sm font-medium">
          {localize('com_ui_watermark_position')}
        </legend>
        {IMAGE_WATERMARK_OVERLAY_POSITIONS.map((position) => (
          <label key={position} className="text-text-secondary flex items-center gap-2 text-sm">
            <input
              type="radio"
              name="watermark-position"
              checked={resolved.position === position}
              onChange={() => update({ position: position as ImageWatermarkOverlayPosition })}
            />
            {localize(POSITION_LABELS[position])}
          </label>
        ))}
      </fieldset>
      {languages.length > 1 && (
        <fieldset disabled={!canEdit || !enabled} className="flex flex-col gap-2">
          <legend className="text-text-primary text-sm font-medium">
            {localize('com_ui_watermark_language')}
          </legend>
          {languages.map((language) => (
            <label key={language} className="text-text-secondary flex items-center gap-2 text-sm">
              <input
                type="radio"
                name="watermark-language"
                checked={resolved.language === language}
                onChange={() => update({ language })}
              />
              {language.toUpperCase()}
            </label>
          ))}
        </fieldset>
      )}
    </div>
  );
}
