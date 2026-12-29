import { useMemo } from 'react';
import { ChevronDown } from 'lucide-react';
import { cn, useLocalize } from '@librechat/client';
import type { CSSProperties } from 'react';
import type { OutputVariant } from '../../core/parts/output';
import { usePanelChoice } from '../../react/parts/panel';
import { hasToolParams } from '../../core/parts/params';
import useExpandCollapse from './useExpandCollapse';
import OutputRenderer from './OutputRenderer';

function isSimpleObject(obj: unknown): obj is Record<string, string | number | boolean | null> {
  if (typeof obj !== 'object' || obj === null || Array.isArray(obj)) {
    return false;
  }
  const entries = Object.entries(obj);
  if (entries.length === 0 || entries.length > 8) {
    return false;
  }
  return entries.every(
    ([, v]) =>
      v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean',
  );
}

function KeyValueInput({ data }: { data: Record<string, string | number | boolean | null> }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
      {Object.entries(data).map(([key, value]) => (
        <div key={key} className="flex items-baseline gap-1.5">
          <span className="text-text-secondary font-medium">{key}</span>
          <span className="bg-surface-tertiary text-text-primary rounded px-1.5 py-0.5">
            {String(value ?? 'null')}
          </span>
        </div>
      ))}
    </div>
  );
}

function formatParamValue(value: unknown): string {
  if (value === null || value === undefined) {
    return '';
  }
  if (typeof value === 'string') {
    return value.length > 200 ? value.slice(0, 200) + '...' : value;
  }
  if (typeof value !== 'object') {
    return String(value);
  }
  const str = JSON.stringify(value);
  return str.length > 200 ? str.slice(0, 200) + '...' : str;
}

function ComplexInput({ data }: { data: Record<string, unknown> }) {
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
      {Object.entries(data).map(([key, value]) => (
        <div key={key} className="flex items-baseline gap-1.5">
          <span className="text-text-secondary font-medium">{key}</span>
          <span className="bg-surface-tertiary text-text-primary max-w-[18.75rem] truncate overflow-hidden rounded px-1.5 py-0.5 font-mono">
            {formatParamValue(value)}
          </span>
        </div>
      ))}
    </div>
  );
}

function InputRenderer({ input }: { input: string }) {
  if (!input || input.trim().length === 0) {
    return null;
  }

  try {
    const parsed = JSON.parse(input);
    if (isSimpleObject(parsed)) {
      return <KeyValueInput data={parsed} />;
    }
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return <ComplexInput data={parsed as Record<string, unknown>} />;
    }
    // Valid JSON but not a plain object (array, string, number, boolean) — render formatted
    return (
      <pre dir="ltr" className="text-text-primary text-xs whitespace-pre-wrap">
        {typeof parsed === 'string' ? parsed : JSON.stringify(parsed, null, 2)}
      </pre>
    );
  } catch {
    // Not JSON — render as plain text
    return (
      <pre dir="ltr" className="text-text-primary text-xs whitespace-pre-wrap">
        {input}
      </pre>
    );
  }
}

export default function ToolCallInfo({
  input,
  output,
  variant,
}: {
  input: string;
  output?: string | null;
  variant?: OutputVariant;
}): React.JSX.Element {
  const localize = useLocalize();
  const [showParams, setShowParams] = usePanelChoice('params');
  const { style: paramsExpandStyle, ref: paramsExpandRef } = useExpandCollapse(showParams);

  const hasParams = useMemo(() => hasToolParams(input), [input]);

  return (
    <div className="w-full p-3">
      {output && <OutputRenderer text={output} variant={variant} />}
      {output && hasParams && <div className="border-border-inset my-2 border-t" />}
      {hasParams && (
        <>
          <button
            type="button"
            className={cn(
              'text-text-secondary inline-flex items-center gap-1 text-xs',
              'focus-visible:ring-focus-subtle focus-visible:ring-2 focus-visible:outline-hidden',
            )}
            onClick={() => setShowParams(!showParams)}
            aria-expanded={showParams}
          >
            <span>{localize('com_ui_parameters')}</span>
            <ChevronDown
              className={cn(
                'size-3 shrink-0 transition-transform duration-200 ease-out',
                showParams && 'rotate-180',
              )}
              aria-hidden="true"
            />
          </button>
          <div
            className="tool-call-expand"
            style={
              {
                '--tool-expand-rows': paramsExpandStyle.gridTemplateRows,
                '--tool-expand-opacity': paramsExpandStyle.opacity,
                '--tool-expand-transition': paramsExpandStyle.transition,
              } as CSSProperties
            }
          >
            <div className="overflow-hidden pt-1" ref={paramsExpandRef}>
              <InputRenderer input={input} />
            </div>
          </div>
        </>
      )}
    </div>
  );
}
