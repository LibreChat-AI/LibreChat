import React, { memo, useState, useEffect, useCallback, useMemo } from 'react';
import { Lightbulb, ChevronDown, Copy, Check } from 'lucide-react';
import type { MouseEvent } from 'react';
import type { LocalizeFunction } from '~/common';
import type { TranslationKeys } from '~/hooks';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

// Step status types for backend SSE integration
export interface IntegrationProcessingStep {
  id: string;
  label: string;
  status: 'pending' | 'processing' | 'complete' | 'error';
  details?: string;
  timestamp?: number;
  /** Raw values the server attaches to a step once it knows them (the query, a count, a name). */
  params?: Record<string, unknown>;
}

type IntegrationType = 'gmail' | 'sheets' | 'youtube';

interface IntegrationThinkingProps {
  isComplete?: boolean;
  integrationType: IntegrationType;
  // Backend sends real-time step updates via SSE
  realTimeSteps?: IntegrationProcessingStep[];
  // Optional raw backend data preview for dropdown content
  rawData?: any;
  // Model information and reason for success/failure
  model?: string;
  reason?: string;
  success?: boolean;
  // Thinking/analysis process from backend
  thinking?: string;
}

/**
 * The label for each step the server reports, by integration and step id, in the order the steps
 * run. The server's own text for a step id not listed here is shown as it arrives.
 */
const STEP_LABEL_KEYS = {
  gmail: {
    parse: 'com_ui_integration_step_gmail_parse',
    convert: 'com_ui_integration_step_gmail_convert',
    fetch: 'com_ui_integration_step_gmail_fetch',
    analyze: 'com_ui_integration_step_gmail_analyze',
    generate: 'com_ui_integration_step_gmail_generate',
  },
  sheets: {
    parse: 'com_ui_integration_step_sheets_parse',
    connect: 'com_ui_integration_step_sheets_connect',
    fetch: 'com_ui_integration_step_sheets_fetch',
    analyze: 'com_ui_integration_step_sheets_analyze',
    generate: 'com_ui_integration_step_insights',
  },
  youtube: {
    parse: 'com_ui_integration_step_youtube_parse',
    fetch: 'com_ui_integration_step_youtube_fetch',
    analyze: 'com_ui_integration_step_youtube_analyze',
    generate: 'com_ui_integration_step_insights',
  },
} satisfies Record<IntegrationType, Record<string, TranslationKeys>>;

/** The value a table holds for a step id, ignoring inherited members such as `toString`. */
const lookupStep = <T,>(table: Partial<Record<string, T>>, stepId: string): T | undefined =>
  Object.hasOwn(table, stepId) ? table[stepId] : undefined;

const getStepLabelKey = (
  integrationType: IntegrationType,
  stepId: string,
): TranslationKeys | undefined =>
  lookupStep<TranslationKeys>(STEP_LABEL_KEYS[integrationType], stepId);

type StepParams = IntegrationProcessingStep['params'];

/** Longest user-supplied value (a query, a search, a sheet name) a step label repeats. */
const PARAM_MAX_CHARS = 120;

/** A text value from a step's params, on one line and cut to a readable length. */
const readText = (params: StepParams, name: string): string | undefined => {
  const value = params?.[name];
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.replace(/\s+/g, ' ').trim();
  if (normalized === '') {
    return undefined;
  }
  return normalized.length <= PARAM_MAX_CHARS
    ? normalized
    : `${normalized.slice(0, PARAM_MAX_CHARS)}…`;
};

/** A count from a step's params. */
const readCount = (params: StepParams, name: string): number | undefined => {
  const value = params?.[name];
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
};

/** A step's label built from its params, or undefined while the step has none. */
type StepDetailLabel = (params: StepParams, localize: LocalizeFunction) => string | undefined;

const textLabel =
  (key: TranslationKeys, name: string): StepDetailLabel =>
  (params, localize) => {
    const value = readText(params, name);
    return value != null ? localize(key, { 0: value }) : undefined;
  };

const countLabel =
  (key: TranslationKeys, noneKey: TranslationKeys, name: string): StepDetailLabel =>
  (params, localize) => {
    const count = readCount(params, name);
    if (count == null) {
      return undefined;
    }
    return count === 0 ? localize(noneKey) : localize(key, { count });
  };

/**
 * Labels that repeat what a step found, by integration and step id. A step without its params
 * yet keeps the generic label from {@link STEP_LABEL_KEYS}.
 */
const STEP_DETAIL_LABELS: Record<IntegrationType, Partial<Record<string, StepDetailLabel>>> = {
  gmail: {
    parse: textLabel('com_ui_integration_step_gmail_parse_query', 'query'),
    convert: textLabel('com_ui_integration_step_gmail_convert_search', 'search'),
    fetch: countLabel(
      'com_ui_integration_step_gmail_fetch_count',
      'com_ui_integration_step_gmail_fetch_none',
      'count',
    ),
  },
  sheets: {
    parse: textLabel('com_ui_integration_step_sheets_parse_query', 'query'),
    connect: textLabel('com_ui_integration_step_sheets_connect_name', 'sheetName'),
    fetch: countLabel(
      'com_ui_integration_step_sheets_fetch_count',
      'com_ui_integration_step_sheets_fetch_none',
      'rowCount',
    ),
  },
  youtube: {
    parse: textLabel('com_ui_integration_step_youtube_parse_query', 'query'),
    fetch: countLabel(
      'com_ui_integration_step_youtube_fetch_count',
      'com_ui_integration_step_youtube_fetch_none',
      'count',
    ),
  },
};

const INTEGRATION_NAMES: Record<IntegrationType, string> = {
  gmail: 'Gmail',
  sheets: 'Sheets',
  youtube: 'YouTube',
};

const ANIMATION_TIMING = {
  MESSAGE_INTERVAL: 2000,
  DOTS_INTERVAL: 500,
  MAX_DOTS: 3,
} as const;

/** Status markers drawn beside each step; the step's label carries its meaning. */
const STEP_ICON_GLYPHS = {
  complete: '✓',
  processing: '→',
  error: '✕',
  pending: '○',
} as const;

/** Plain-text marker for a step in the copied summary. */
const getStepGlyph = (status: IntegrationProcessingStep['status']): string => {
  if (status === 'complete') {
    return '✓';
  }
  if (status === 'processing') {
    return '→';
  }
  return '○';
};

/** Step icon in the completed view. */
const CompletedStepIcon = ({ status }: { status: IntegrationProcessingStep['status'] }) => {
  if (status === 'complete') {
    return (
      <span className="mt-1 text-green-500" aria-hidden="true">
        {STEP_ICON_GLYPHS.complete}
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="mt-1 text-red-500" aria-hidden="true">
        {STEP_ICON_GLYPHS.error}
      </span>
    );
  }
  return <div className="mt-1.5 h-1.5 w-1.5 shrink-0 rounded-full bg-current opacity-70" />;
};

/** Step icon in the in-progress view. */
const ProcessingStepIcon = ({ status }: { status: IntegrationProcessingStep['status'] }) => {
  if (status === 'complete') {
    return (
      <span className="mt-1 text-green-500" aria-hidden="true">
        {STEP_ICON_GLYPHS.complete}
      </span>
    );
  }
  if (status === 'processing') {
    return (
      <span className="mt-1 animate-pulse text-blue-400" aria-hidden="true">
        {STEP_ICON_GLYPHS.processing}
      </span>
    );
  }
  if (status === 'error') {
    return (
      <span className="mt-1 text-red-500" aria-hidden="true">
        {STEP_ICON_GLYPHS.error}
      </span>
    );
  }
  return (
    <span className="mt-1 opacity-30" aria-hidden="true">
      {STEP_ICON_GLYPHS.pending}
    </span>
  );
};

// Thinking content display
const ThinkingContent = memo(({ children }: { children: React.ReactNode }) => {
  return (
    <div className="border-border-medium bg-surface-tertiary text-text-secondary relative rounded-3xl border p-4">
      <p className="leading-[26px] whitespace-pre-wrap">{children}</p>
    </div>
  );
});

// Thinking button
const ThinkingButton = memo(
  ({
    isExpanded,
    onClick,
    label,
    content,
  }: {
    isExpanded: boolean;
    onClick: (e: MouseEvent<HTMLButtonElement>) => void;
    label: string;
    content?: string;
  }) => {
    const localize = useLocalize();
    const [isCopied, setIsCopied] = useState(false);

    const handleCopy = useCallback(
      (e: MouseEvent<HTMLButtonElement>) => {
        e.stopPropagation();
        if (content) {
          navigator.clipboard.writeText(content);
          setIsCopied(true);
          setTimeout(() => setIsCopied(false), 2000);
        }
      },
      [content],
    );

    return (
      <div className="group/thinking flex w-full items-center justify-between gap-2">
        <button
          type="button"
          onClick={onClick}
          className="group/button flex flex-1 items-center justify-start rounded-lg text-sm leading-[18px]"
        >
          <span className="relative mr-1.5 inline-flex h-[18px] w-[18px] items-center justify-center">
            <Lightbulb className="icon-sm text-text-secondary absolute opacity-100 transition-opacity group-hover/button:opacity-0" />
            <ChevronDown
              className={cn(
                'icon-sm text-text-primary absolute transform-gpu opacity-0 transition-all duration-300 group-hover/button:opacity-100',
                isExpanded && 'rotate-180',
              )}
            />
          </span>
          {label}
        </button>
        {content && (
          <button
            type="button"
            onClick={handleCopy}
            title={
              isCopied
                ? localize('com_ui_integration_copied')
                : localize('com_ui_integration_copy_thinking')
            }
            className={cn(
              'text-text-secondary-alt rounded-lg p-1.5 transition-colors duration-200',
              isExpanded
                ? 'opacity-0 group-focus-within/thinking-container:opacity-100 group-hover/thinking-container:opacity-100'
                : 'opacity-0',
              'hover:bg-surface-hover hover:text-text-primary',
            )}
          >
            {isCopied ? <Check size={18} /> : <Copy size={18} />}
          </button>
        )}
      </div>
    );
  },
);

const IntegrationThinking = memo(
  ({
    isComplete = false,
    integrationType,
    realTimeSteps,
    rawData,
    model,
    reason,
    success,
    thinking,
  }: IntegrationThinkingProps) => {
    const localize = useLocalize();
    const [currentMessageIndex, setCurrentMessageIndex] = useState(0);
    const [dots, setDots] = useState('');
    const [isExpanded, setIsExpanded] = useState(false);

    // Use real-time backend steps from SSE if available
    const isUsingRealTimeData = !!realTimeSteps && realTimeSteps.length > 0;

    // Step labels in run order, cycled while no real-time data has arrived
    const stepLabels: TranslationKeys[] = useMemo(
      () => Object.values(STEP_LABEL_KEYS[integrationType]),
      [integrationType],
    );

    // Real-time backend steps, labelled by step id and their params; an unknown id keeps the
    // server's text
    const resolvedSteps = useMemo(
      () =>
        realTimeSteps?.map((step) => {
          const detailed = lookupStep(STEP_DETAIL_LABELS[integrationType], step.id)?.(
            step.params,
            localize,
          );
          if (detailed != null) {
            return { ...step, label: detailed };
          }
          const key = getStepLabelKey(integrationType, step.id);
          return { ...step, label: key != null ? localize(key) : step.details || step.label };
        }),
      [realTimeSteps, integrationType, localize],
    );

    // Simulated message cycling (fallback when no real-time data)
    const currentMessage = useMemo(() => {
      const cycled = stepLabels[currentMessageIndex];
      const fallback =
        cycled != null ? localize(cycled) : localize('com_ui_integration_processing');
      if (isUsingRealTimeData) {
        // Show current processing step from backend
        const processingStep = resolvedSteps?.find((s) => s.status === 'processing');
        return processingStep?.label || fallback;
      }
      // Cycle through simulated messages
      return fallback;
    }, [isUsingRealTimeData, resolvedSteps, stepLabels, currentMessageIndex, localize]);

    // Build raw data preview content for dropdown (Gmail/Sheets) -- Now purely JSON
    const rawPreviewText = useMemo(() => {
      if (!rawData) return '';
      try {
        // Return beautiful JSON format
        return JSON.stringify(rawData, null, 2);
      } catch {
        return '';
      }
    }, [rawData]);

    // Message cycling timer for simulation mode
    const cycleMessage = useCallback(() => {
      if (!isUsingRealTimeData) {
        setCurrentMessageIndex((prev) => (prev + 1) % stepLabels.length);
      }
    }, [isUsingRealTimeData, stepLabels.length]);

    // Dots animation for thinking indicator
    const cycleDots = useCallback(() => {
      setDots((prev) => (prev.length >= ANIMATION_TIMING.MAX_DOTS ? '' : prev + '.'));
    }, []);

    // Setup animation intervals
    useEffect(() => {
      if (isComplete) return;

      // Cycle messages if in simulation mode
      const messageInterval = !isUsingRealTimeData
        ? setInterval(cycleMessage, ANIMATION_TIMING.MESSAGE_INTERVAL)
        : null;

      // Both phases: Animate dots
      const dotsInterval = setInterval(cycleDots, ANIMATION_TIMING.DOTS_INTERVAL);

      return () => {
        if (messageInterval) clearInterval(messageInterval);
        clearInterval(dotsInterval);
      };
    }, [isComplete, isUsingRealTimeData, cycleMessage, cycleDots]);

    const handleClick = useCallback((e: MouseEvent<HTMLButtonElement>) => {
      e.preventDefault();
      setIsExpanded((prev) => !prev);
    }, []);

    // Label shows integration type and status
    const integrationName = INTEGRATION_NAMES[integrationType];
    const label = isComplete
      ? localize('com_ui_integration_analysis_complete')
      : localize('com_ui_integration_processing_query', { 0: integrationName });

    // Build copy content string
    const copyContent = useMemo(() => {
      if (isUsingRealTimeData) {
        return (
          resolvedSteps?.map((s) => `${getStepGlyph(s.status)} ${s.label}`).join('\n') +
          (rawPreviewText ? `\n\n${rawPreviewText}` : '')
        );
      }
      return `${currentMessage}${dots}` + (rawPreviewText ? `\n\n${rawPreviewText}` : '');
    }, [isUsingRealTimeData, resolvedSteps, currentMessage, dots, rawPreviewText]);

    // Determine steps to render (real-time data or fallback)
    let stepsToRender: Array<
      Pick<IntegrationProcessingStep, 'id' | 'label' | 'status' | 'details'>
    > = [];
    if (resolvedSteps && resolvedSteps.length > 0) {
      stepsToRender = resolvedSteps;
    } else if (isComplete && rawData) {
      stepsToRender = [
        {
          id: 'fetch',
          label: localize('com_ui_integration_step_data_retrieved'),
          status: 'complete',
        },
      ];
    }

    // Render completion state
    if (isComplete) {
      return (
        <div className="group/thinking-container mb-4">
          <div className="bg-presentation sticky top-0 z-10 pt-2 pb-2">
            <ThinkingButton
              isExpanded={isExpanded}
              onClick={handleClick}
              label={label}
              content={copyContent}
            />
          </div>
          <div
            className={cn('grid transition-all duration-300 ease-out', isExpanded && 'mb-8')}
            style={{
              gridTemplateRows: isExpanded ? '1fr' : '0fr',
            }}
          >
            <div className="overflow-hidden">
              <ThinkingContent>
                <div>
                  {/* Thinking Process Section */}
                  {thinking && (
                    <div className="bg-surface-secondary border-border-light mb-4 rounded-lg border p-3">
                      <div className="text-text-secondary text-sm whitespace-pre-wrap">
                        {thinking}
                      </div>
                    </div>
                  )}
                  {/* Model and Reason Section */}
                  {(model || reason) && (
                    <div className="bg-surface-secondary border-border-light mb-4 rounded-lg border p-3">
                      {model && (
                        <div className="mb-2 flex items-start gap-2">
                          <span className="text-text-secondary min-w-fit text-xs font-semibold">
                            {localize('com_ui_integration_model_prefix')}
                          </span>
                          <span className="text-text-primary font-mono text-xs">{model}</span>
                        </div>
                      )}
                      {reason && (
                        <div className="flex items-start gap-2">
                          <span className="text-text-secondary min-w-fit text-xs font-semibold">
                            {localize('com_ui_status_prefix')}
                          </span>
                          <span
                            className={cn('text-xs', success ? 'text-green-500' : 'text-amber-500')}
                          >
                            {reason}
                          </span>
                        </div>
                      )}
                    </div>
                  )}

                  {stepsToRender.length > 0 && (
                    <div className="mb-4 flex flex-col gap-1">
                      {stepsToRender.map((step) => (
                        <div
                          key={step.id}
                          className={cn(
                            'flex flex-col gap-2',
                            step.status === 'error' ? 'text-red-400' : 'text-text-secondary',
                          )}
                        >
                          <div className="flex items-start gap-2">
                            <CompletedStepIcon status={step.status} />
                            <span>{step.label}</span>
                          </div>
                          {/* Render raw data specifically after the fetch step */}
                          {step.id === 'fetch' && rawPreviewText && (
                            <div className="mt-2 mb-2 ml-6">
                              <div className="bg-surface-tertiary text-text-secondary border-border-light overflow-x-auto rounded-md border p-3 font-mono text-xs whitespace-pre shadow-sm">
                                {rawPreviewText}
                              </div>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </ThinkingContent>
            </div>
          </div>
        </div>
      );
    }

    // Render processing state
    return (
      <div className="group/thinking-container mb-4">
        <div className="bg-presentation sticky top-0 z-10 pt-2 pb-2">
          <ThinkingButton
            isExpanded={isExpanded}
            onClick={handleClick}
            label={label}
            content={copyContent}
          />
        </div>
        <div
          className={cn('grid transition-all duration-300 ease-out', isExpanded && 'mb-8')}
          style={{
            gridTemplateRows: isExpanded ? '1fr' : '0fr',
          }}
        >
          <div className="overflow-hidden">
            <ThinkingContent>
              <div className="flex flex-col gap-1">
                {isUsingRealTimeData ? (
                  resolvedSteps?.map((step) => (
                    <div
                      key={step.id}
                      className={cn(
                        'flex flex-col gap-2 transition-colors duration-200',
                        step.status === 'processing' ? 'text-text-primary' : 'text-text-secondary',
                      )}
                    >
                      <div className="flex items-start gap-2">
                        <ProcessingStepIcon status={step.status} />
                        <span className={cn(step.status === 'processing' && 'animate-pulse')}>
                          {step.label}
                          {step.status === 'processing' ? dots : ''}
                        </span>
                      </div>
                      {/* Render raw data specifically after the fetch step */}
                      {step.id === 'fetch' && rawPreviewText && (
                        <div className="mt-2 mb-2 ml-6">
                          <div className="bg-surface-tertiary text-text-secondary border-border-light overflow-x-auto rounded-md border p-3 font-mono text-xs whitespace-pre shadow-sm">
                            {rawPreviewText}
                          </div>
                        </div>
                      )}
                    </div>
                  ))
                ) : (
                  <div className="animate-pulse leading-[26px] whitespace-pre-wrap">
                    {currentMessage}
                    {dots}
                  </div>
                )}
              </div>
            </ThinkingContent>
          </div>
        </div>
      </div>
    );
  },
);

ThinkingButton.displayName = 'IntegrationThinkingButton';
ThinkingContent.displayName = 'IntegrationThinkingContent';
IntegrationThinking.displayName = 'IntegrationThinking';

export default IntegrationThinking;
