import { memo, useRef, useMemo, useState, useEffect } from 'react';
import * as Ariakit from '@ariakit/react';
import { ChevronDown } from 'lucide-react';
import { Button, TooltipAnchor, useMediaQuery, useLocalize, cn } from '@librechat/client';
import type { TConversation, SettingDefinition, TReasoningOverride } from 'librechat-data-provider';
import type { NamedExoticComponent } from 'react';
import Effort, { effortRank, resolveEffortLabel } from './Effort';

export interface ThinkingControlProps {
  index: number;
  setting: SettingDefinition;
  conversation: TConversation | null;
  value?: TReasoningOverride;
  disabled: boolean;
  onChange: (value: TReasoningOverride) => void;
}

/** Past the 160ms label transition plus two animation frames, with room for a busy frame. */
const LABEL_ROLL_FALLBACK_MS = 260;

/** The label roll's state: the word shown, the one leaving, and which way they move. */
type LabelState = {
  text: string;
  rank: number;
  previous: string | null;
  up: boolean;
  turn: number;
};

/** The conversation's stored value for a setting key, read without widening its type. */
function readSetting(conversation: TConversation | null, key: string): unknown {
  if (conversation == null) {
    return undefined;
  }
  const fields: Record<string, unknown> = conversation;
  return fields[key];
}

/**
 * The composer's thinking-level button and its popup: the trigger names the level the next turn
 * runs at, and the popup holds the Effort track. The host resolves the setting, the value and
 * where a change is staged; this only renders them.
 */
function ThinkingControl({
  index,
  setting,
  conversation,
  value,
  disabled,
  onChange,
}: ThinkingControlProps) {
  const localize = useLocalize();
  /* Ariakit owns the open state rather than a controlled `open`/`setOpen` pair:
     with the controlled form, hide-on-interact-outside fired on mousedown and
     the disclosure's own click re-opened it, so a second click never closed the
     popup. */
  /* Above the composer on a phone, where the composer sits at the bottom of the
     screen and a popup below it would open off the edge or under the keyboard. */
  const isMobile = useMediaQuery('(max-width: 767px)');
  const popover = Ariakit.usePopoverStore({ placement: isMobile ? 'top' : 'bottom' });
  const open = popover.useState('open');
  const disclosureRef = useRef<HTMLButtonElement>(null);
  const [settledTurn, setSettledTurn] = useState(0);

  /* The conversation only holds a value once the user touches the control; an
     admin can still override the setting's default (e.g. reasoning_effort:
     high), and labelling that state Auto would disagree with what actually
     runs, and with the Parameters panel. */
  const raw =
    value?.key === setting.key
      ? value.value
      : (readSetting(conversation, setting.key) ?? setting.default);
  const currentValue = raw == null ? undefined : String(raw);
  const display =
    currentValue == null
      ? localize('com_ui_auto')
      : resolveEffortLabel(setting, currentValue, localize);

  /* The word on the button moves with the level: up for a higher one, down for
     a lower one, the outgoing word staying behind as a blurred ghost until it
     has cleared. `turn` restarts the animation for each change. */
  const rank = effortRank(setting, currentValue);
  const [label, setLabel] = useState<LabelState>({
    text: display,
    rank,
    previous: null,
    up: true,
    turn: 0,
  });
  if (label.text !== display) {
    setLabel({
      text: display,
      rank,
      previous: label.text,
      up: rank >= label.rank,
      turn: label.turn + 1,
    });
  }
  const clearPrevious = (turn: number) =>
    setLabel((state) => (state.turn === turn ? { ...state, previous: null } : state));

  /* The outgoing word normally leaves when its transition ends. A host that
     does not load the package stylesheet or reduces motion to none would not
     fire `transitionend`, so the fallback timer clears it either way. */
  const rolling = label.previous != null;
  useEffect(() => {
    if (label.turn === 0) {
      return;
    }
    const turn = label.turn;
    let innerFrame: number | null = null;
    const outerFrame = requestAnimationFrame(() => {
      innerFrame = requestAnimationFrame(() => {
        setSettledTurn(turn);
      });
    });
    return () => {
      cancelAnimationFrame(outerFrame);
      if (innerFrame != null) {
        cancelAnimationFrame(innerFrame);
      }
    };
  }, [label.turn]);

  useEffect(() => {
    if (!rolling) {
      return;
    }
    const turn = label.turn;
    const timer = window.setTimeout(
      () => setLabel((state) => (state.turn === turn ? { ...state, previous: null } : state)),
      LABEL_ROLL_FALLBACK_MS,
    );
    return () => window.clearTimeout(timer);
  }, [rolling, label.turn]);

  /* Every label this button can show, in the active language. Rendered as
     zero-height grid sizers only while the popup is open so the slot follows
     browser zoom and font scaling naturally without inline pixel widths. */
  const optionLabels = useMemo(() => {
    const seen = new Set<string>([localize('com_ui_auto')]);
    for (const option of setting.options ?? []) {
      const raw = String(option);
      seen.add(resolveEffortLabel(setting, raw, localize));
    }
    return [...seen];
  }, [setting, localize]);
  const labelSettled = settledTurn === label.turn;

  /* Opens downward on wider screens; Ariakit flips it above on its own once
     the composer sits low enough in the viewport that there is no room below. */
  return (
    <Ariakit.PopoverProvider store={popover}>
      {/* Named on hover like the mic and send buttons: closed, the trigger shows
          only the level, which says nothing about what it sets. */}
      <Ariakit.PopoverDisclosure
        ref={disclosureRef}
        data-testid="composer-thinking-button"
        onClick={(event) => event.stopPropagation()}
        disabled={disabled}
        aria-label={localize('com_ui_composer_thinking_value', { 0: display })}
        render={
          <TooltipAnchor
            description={localize('com_ui_composer_thinking')}
            render={<Button variant="composer-pill" />}
          />
        }
        className="flex shrink-0"
      >
        {/* Closed, the button hugs its label naturally so zoom or font changes
            never clip it. Open, zero-height grid sizers hold the widest option
            at the live font size so picking levels never shifts sibling controls
            in the bar. */}
        <span className="relative inline-grid overflow-hidden text-center whitespace-nowrap">
          {open &&
            optionLabels.map((text) => (
              <span
                key={`sizer-${text}`}
                aria-hidden="true"
                className="pointer-events-none invisible col-start-1 row-start-1 h-0 overflow-hidden select-none"
              >
                {text}
              </span>
            ))}
          {label.previous != null && (
            <span
              key={`out-${label.turn}`}
              aria-hidden="true"
              data-settled={labelSettled || undefined}
              onTransitionEnd={(event) => {
                if (event.target === event.currentTarget) {
                  clearPrevious(label.turn);
                }
              }}
              className={cn(
                'col-start-1 row-start-1',
                label.up ? 'composer-label-out-up' : 'composer-label-out-down',
              )}
            >
              {label.previous}
            </span>
          )}
          <span
            key={`in-${label.turn}`}
            data-settled={labelSettled || undefined}
            className={cn(
              'col-start-1 row-start-1',
              label.turn > 0 && (label.up ? 'composer-label-in-up' : 'composer-label-in-down'),
            )}
          >
            {display}
          </span>
        </span>
        {/* Turns to point at the popup, which is the only cue that the button
            and the panel below it are one control. */}
        <ChevronDown
          className={cn('animate-composer-icon size-3 shrink-0 opacity-60', open && '-rotate-180')}
          aria-hidden="true"
        />
      </Ariakit.PopoverDisclosure>
      <Ariakit.Popover
        portal
        data-chat-pane-portal={index}
        gutter={8}
        unmountOnHide
        onClick={(event) => event.stopPropagation()}
        /* Without this the trigger could not close the popup: mousedown on it
           counts as "outside", so Ariakit hid the popup and the button's own
           click immediately re-opened it. Excluding the trigger leaves a single
           clean toggle. */
        hideOnInteractOutside={(event) =>
          !(event.target instanceof Node && disclosureRef.current?.contains(event.target) === true)
        }
        /* On a phone the button sits inside the composer, so opening above the
           button alone would cover the message field. It rises from the
           composer's top edge instead, still centred over its button. */
        getAnchorRect={
          isMobile
            ? (anchor) => {
                const button = anchor?.getBoundingClientRect();
                const composer = anchor?.closest('form')?.getBoundingClientRect();
                if (button == null || composer == null) {
                  return null;
                }
                return { x: button.x, y: composer.y, width: button.width, height: 0 };
              }
            : undefined
        }
        aria-label={localize('com_ui_composer_thinking_value', { 0: display })}
        /* `border-light` resolves to the same value as `surface-tertiary`, so
           the edge was invisible against the popup's own background. */
        className="animate-composer-popover border-border-medium bg-surface-tertiary rounded-theme-popover z-50 border shadow-lg outline-hidden"
      >
        <Effort setting={setting} conversation={conversation} value={value} onChange={onChange} />
      </Ariakit.Popover>
    </Ariakit.PopoverProvider>
  );
}

const MemoThinkingControl: NamedExoticComponent<ThinkingControlProps> = memo(ThinkingControl);

export default MemoThinkingControl;
