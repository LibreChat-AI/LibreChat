import { useEffect, useId, useMemo, useRef, useState, useCallback } from 'react';
import copy from 'copy-to-clipboard';
import { ChevronDown } from 'lucide-react';
import { Constants } from 'librechat-data-provider';
import { cn, Button, useLocalize, disclosureChevronVariants } from '@librechat/client';
import type { TranslationKeys } from '@librechat/client';
import type { CSSProperties } from 'react';
import {
  useToolContentRequest,
  useToolContentPending,
  toolPanelSpacingClassName,
} from '../../react/parts/disclosure';
import { NAV_CLEARANCE, PANE_COPY_REVEAL, TOOL_ROW_CLASSES, ROW_GLYPH_SLOT } from './rows';
import { unescapeJsonString } from '../../core/parts/parseJsonField';
import { usePanelChoice } from '../../react/parts/panel';
import { useMessagePartsHost } from '../../react/host';
import useExpandCollapse from './useExpandCollapse';
import CopyButton from './CopyButton';

export interface AgentHandoffProps {
  name: string;
  args: string | Record<string, unknown>;
}

interface HandoffField {
  key?: string;
  value: string;
}

const PARTIAL_STRING_FIELD = /^\s*\{\s*"([^"\\]+)"\s*:\s*"((?:[^"\\]|\\.)*)/s;

function formatValue(value: unknown): string {
  if (typeof value === 'string') {
    return value.trim();
  }
  if (value == null) {
    return '';
  }
  if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'bigint') {
    return String(value);
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return '';
  }
}

function fieldsFromRecord(record: Record<string, unknown>): HandoffField[] {
  return Object.entries(record).reduce<HandoffField[]>((fields, [key, rawValue]) => {
    const value = formatValue(rawValue);
    if (value) {
      fields.push({ key, value });
    }
    return fields;
  }, []);
}

function parseHandoffFields(args: string | Record<string, unknown>): HandoffField[] {
  if (typeof args !== 'string') {
    return fieldsFromRecord(args);
  }

  const trimmed = args.trim();
  if (!trimmed) {
    return [];
  }

  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return fieldsFromRecord(parsed as Record<string, unknown>);
    }
    const value = formatValue(parsed);
    return value ? [{ value }] : [];
  } catch {
    const partialField = trimmed.match(PARTIAL_STRING_FIELD);
    if (partialField) {
      const value = unescapeJsonString(partialField[2]);
      return value ? [{ key: partialField[1], value }] : [];
    }
    return trimmed.startsWith('{') ? [] : [{ value: trimmed }];
  }
}

/**
 * The SDK's own prompt keys, which are the ones that carry product meaning.
 * Any other key is an admin-authored `promptKey` from the agent graph (see
 * `handoffPromptKeyCompatibility`), so it is author content with no
 * localization key to map to and is left as written, like an agent's own name.
 */
const HANDOFF_FIELD_LABELS: Record<string, TranslationKeys> = {
  instruction: 'com_ui_handoff_field_instructions',
  instructions: 'com_ui_handoff_field_instructions',
  context: 'com_ui_handoff_field_context',
};

function fieldLabel(key: string, localize: (translationKey: TranslationKeys) => string): string {
  const known = HANDOFF_FIELD_LABELS[key.toLowerCase()];
  if (known) {
    return localize(known);
  }
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : key;
}

export default function AgentHandoff({
  name,
  args: _args = '',
}: AgentHandoffProps): React.JSX.Element {
  const localize = useLocalize();
  const { useAgent, renderAgentIcon } = useMessagePartsHost();
  const [showInfo, setShowInfo] = usePanelChoice('info');
  useToolContentRequest(showInfo);
  const [isCopied, setIsCopied] = useState(false);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout>>();
  const contentId = useId();
  const headingId = `${contentId}-heading`;
  const { style: expandStyle, ref: expandRef } = useExpandCollapse(showInfo);

  useEffect(() => () => clearTimeout(copiedTimerRef.current), []);

  const targetAgentId = useMemo(() => {
    if (typeof name !== 'string' || !name.startsWith(Constants.LC_TRANSFER_TO_)) {
      return null;
    }
    return name.replace(Constants.LC_TRANSFER_TO_, '');
  }, [name]);

  const targetAgent = useAgent(targetAgentId ?? '');

  const fields = useMemo(() => parseHandoffFields(_args), [_args]);
  const copyText = useMemo(
    () =>
      fields.length === 1
        ? fields[0].value
        : fields
            .map(({ key, value }) => `${key ? `${fieldLabel(key, localize)}\n` : ''}${value}`)
            .join('\n\n'),
    [fields, localize],
  );
  const hasInfo = fields.length > 0;
  const agentName = targetAgent?.name || localize('com_ui_agent');

  /** `copy-to-clipboard` rather than `navigator.clipboard`, matching the other
   *  message-content copy controls: the async API is undefined on a
   *  non-secure origin (a LAN deployment served over http), where
   *  dereferencing it throws before any rejection handler can run and the
   *  button silently does nothing. */
  const contentPending = useToolContentPending();
  const handleCopy = useCallback(() => {
    if (contentPending || !copy(copyText, { format: 'text/plain' })) {
      return;
    }
    clearTimeout(copiedTimerRef.current);
    setIsCopied(true);
    copiedTimerRef.current = setTimeout(() => setIsCopied(false), 2000);
  }, [contentPending, copyText]);

  return (
    <div>
      <div className={TOOL_ROW_CLASSES}>
        <Button
          variant="disclosure"
          className="group/disclosure min-w-0"
          disabled={!hasInfo}
          onClick={hasInfo ? () => setShowInfo(!showInfo) : undefined}
          aria-expanded={hasInfo ? showInfo : undefined}
          aria-controls={hasInfo ? contentId : undefined}
          aria-label={`${localize('com_ui_transferred_to')} ${agentName}`}
        >
          <span className={ROW_GLYPH_SLOT} aria-hidden="true">
            <span className="ring-border-light flex size-5 shrink-0 items-center justify-center overflow-hidden rounded-full ring-1">
              {renderAgentIcon(targetAgent)}
            </span>
          </span>
          <span className="tool-status-text text-text-secondary min-w-0 truncate font-medium">
            <span>{localize('com_ui_transferred_to')}</span>{' '}
            <span className="text-text-primary">{agentName}</span>
          </span>
          {hasInfo && (
            <ChevronDown
              className={cn(
                disclosureChevronVariants({ expanded: showInfo }),
                'ms-auto size-4 shrink-0 translate-y-[0.0625rem]',
              )}
              aria-hidden="true"
            />
          )}
        </Button>
      </div>
      <div
        id={contentId}
        className="tool-call-expand"
        style={
          {
            '--tool-expand-rows': expandStyle.gridTemplateRows,
            '--tool-expand-opacity': expandStyle.opacity,
            '--tool-expand-transition': expandStyle.transition,
          } as CSSProperties
        }
        aria-hidden={!showInfo || undefined}
      >
        <div className="overflow-hidden" ref={expandRef}>
          {hasInfo && (
            <section
              aria-labelledby={headingId}
              className={cn(
                toolPanelSpacingClassName,
                'group/copy border-border-light bg-surface-secondary rounded-theme-call overflow-hidden border p-3',
              )}
            >
              <div
                className={cn(
                  'mb-1.5 flex min-h-5 items-center justify-between gap-2',
                  NAV_CLEARANCE.pad,
                )}
              >
                <span
                  id={headingId}
                  className="text-text-secondary text-3xs font-medium tracking-wide uppercase"
                >
                  {localize('com_ui_handoff_instructions')}
                </span>
                <CopyButton
                  isCopied={isCopied}
                  iconOnly
                  compact
                  onClick={handleCopy}
                  disabled={contentPending}
                  label={localize('com_ui_copy_to_clipboard')}
                  copiedLabel={localize('com_ui_copied_to_clipboard')}
                  className={cn('-my-1 shrink-0', PANE_COPY_REVEAL)}
                />
              </div>
              {fields.length === 1 ? (
                <p className="text-text-primary text-sm leading-6 break-words whitespace-pre-wrap">
                  {fields[0].value}
                </p>
              ) : (
                <dl className="space-y-3">
                  {fields.map(({ key, value }, index) => (
                    <div key={`${key ?? 'field'}-${index}`}>
                      {key && (
                        <dt className="text-text-secondary mb-0.5 text-xs font-medium">
                          {fieldLabel(key, localize)}
                        </dt>
                      )}
                      <dd className="text-text-primary text-sm leading-6 break-words whitespace-pre-wrap">
                        {value}
                      </dd>
                    </div>
                  ))}
                </dl>
              )}
            </section>
          )}
        </div>
      </div>
    </div>
  );
}
