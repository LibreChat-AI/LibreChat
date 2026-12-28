import { Brush, Undo2, Redo2, Trash2, SquareDashed } from 'lucide-react';
import { Radio, Slider, Button, TooltipAnchor, useLocalize } from '@librechat/client';
import type { ReactElement } from 'react';
import type { AreaTool } from '../../../react/area';
import { TOOLTIP_Z_INDEX } from './Corner';

const MIN_SIZE = 2;
const MAX_SIZE = 30;

/** The choice of tool, and what goes with it: the brush's size, or the keys of the rectangle. */
export function Tools({
  tool,
  size,
  onTool,
  onSize,
  keys,
}: {
  tool: AreaTool;
  size: number;
  onTool: (tool: AreaTool) => void;
  onSize: (size: number) => void;
  /** Whether to name the keys that work the rectangle, for a device that has them. */
  keys: boolean;
}): ReactElement {
  const localize = useLocalize();
  const percent = Math.round(size * 100);

  return (
    <div className="flex items-center justify-between gap-3 sm:gap-6">
      <Radio
        aria-label={localize('com_ui_area_mode')}
        value={tool}
        onChange={(value) => onTool(value as AreaTool)}
        options={[
          {
            value: 'brush',
            label: localize('com_ui_area_brush'),
            icon: <Brush className="size-4" />,
          },
          {
            value: 'rect',
            label: localize('com_ui_area_rectangle'),
            icon: <SquareDashed className="size-4" />,
          },
        ]}
      />
      {/* As wide for either tool, so the switch and the undo buttons stay where they are. */}
      <div className="text-text-primary flex min-w-0 flex-1 items-center text-sm sm:w-52 sm:flex-none lg:w-64">
        {tool === 'brush' && (
          <div className="flex min-w-0 flex-1 items-center gap-3 sm:flex-none">
            <span aria-hidden="true">{localize('com_ui_size')}</span>
            <Slider
              aria-label={localize('com_ui_size')}
              aria-valuetext={`${percent}%`}
              className="min-w-0 flex-1 sm:w-36 sm:flex-none"
              min={MIN_SIZE}
              max={MAX_SIZE}
              step={1}
              value={[percent]}
              onValueChange={([value]) => onSize(value / 100)}
            />
          </div>
        )}
        {tool === 'rect' && keys && (
          <div className="hidden items-center gap-2 whitespace-nowrap lg:flex">
            <Key>{localize('com_ui_area_key_arrows')}</Key>
            <span className="me-2">{localize('com_ui_area_key_move')}</span>
            <Key>{localize('com_ui_area_key_shift_arrows')}</Key>
            <span>{localize('com_ui_area_key_resize')}</span>
          </div>
        )}
      </div>
    </div>
  );
}

function Key({ children }: { children: string }) {
  return (
    <kbd className="bg-surface-tertiary text-text-secondary rounded-md px-1.5 py-0.5 font-sans text-xs">
      {children}
    </kbd>
  );
}

function Step({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: ReactElement;
}) {
  return (
    <TooltipAnchor
      zIndex={TOOLTIP_Z_INDEX}
      description={label}
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          {children}
        </Button>
      }
    />
  );
}

export function History({
  undo,
  redo,
  clear,
}: {
  /** Each absent while there is nothing for it to do. */
  undo?: () => void;
  redo?: () => void;
  clear?: () => void;
}): ReactElement {
  const localize = useLocalize();
  return (
    <div className="flex items-center gap-1">
      <Step label={localize('com_ui_undo')} disabled={!undo} onClick={() => undo?.()}>
        <Undo2 className="size-5" aria-hidden="true" />
      </Step>
      <Step label={localize('com_ui_area_redo')} disabled={!redo} onClick={() => redo?.()}>
        <Redo2 className="size-5" aria-hidden="true" />
      </Step>
      <Step label={localize('com_ui_clear')} disabled={!clear} onClick={() => clear?.()}>
        <Trash2 className="size-5" aria-hidden="true" />
      </Step>
    </div>
  );
}
