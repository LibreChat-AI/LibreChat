import { useCallback, forwardRef, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Minus, Plus } from 'lucide-react';
import RCInputNumber from 'rc-input-number';
import { AnimatePresence, motion } from 'framer-motion';
import decimal, { toFixed } from '@rc-component/mini-decimal';
import type { InputNumberProps as NumericProps } from 'rc-input-number';
import type { ValueType } from '@rc-component/mini-decimal';
import { cn, disabledWithinFillClasses, disabledWithinPartsClasses } from '~/utils';
import { useLocalize, useMediaQuery } from '~/hooks';
import { TooltipAnchor } from './Tooltip';
import { Button } from './Button';
import './InputNumber.css';

export type InputNumberProps = NumericProps<ValueType> & {
  unit?: string;
  /** Baseline for stepping from a cleared field. Never persisted until a step. */
  stepBase?: number;
  /** Skip gaps in a setting's allowed values before animating or committing the step. */
  resolveStep?: (next: number, current: number) => number;
  variant?: 'default' | 'option' | 'field';
};

/** Key by decimal place, so crossing 10 or adding a fraction leaves unchanged digits alone.
 * Presence keeps a departing digit at its current position when a step reverses. */
type Slide = { from: string; to: ValueType; direction: number; input: HTMLInputElement };

function Digits({ from, to, direction, input }: Slide) {
  const [text, setText] = useState(from);
  useLayoutEffect(() => {
    // rc-input-number formats the new value in its own layout effect. Read it after that
    // update so stationary zeroes in values like 1.00 stay in place during the slide.
    const frame = requestAnimationFrame(() => {
      setText(input.value || String(to));
    });
    return () => cancelAnimationFrame(frame);
  }, [input, to]);
  const point = text.includes('.') ? text.indexOf('.') : text.length;
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 flex items-center justify-center overflow-clip"
    >
      {Array.from(text, (char, index) => (
        <span key={index - point} className="relative overflow-clip">
          <AnimatePresence initial={text !== from} custom={direction}>
            <motion.span
              key={char}
              className="absolute inset-0"
              initial={{ y: direction * 100 + '%' }}
              animate={{ y: '0%' }}
              exit="out"
              variants={{ out: (sign: number) => ({ y: sign * -100 + '%' }) }}
              transition={{ duration: 0.16, ease: 'easeOut' }}
            >
              {char}
            </motion.span>
          </AnimatePresence>
          <span className="invisible">{char}</span>
        </span>
      ))}
    </span>
  );
}

function StepButton({
  up,
  disabled,
  change,
}: {
  up: boolean;
  disabled: boolean;
  change: () => void;
}) {
  const localize = useLocalize();
  const label = localize(up ? 'com_ui_increase' : 'com_ui_decrease');
  const Icon = up ? Plus : Minus;
  const timer = useRef<number>();
  const repeated = useRef(false);
  const latest = useRef(change);
  latest.current = change;
  const stop = useCallback(() => {
    window.clearTimeout(timer.current);
    window.removeEventListener('blur', stop);
  }, []);
  useEffect(() => stop, [disabled, stop]);

  return (
    <TooltipAnchor
      description={label}
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="shrink-0 touch-none select-none"
          aria-label={label}
          disabled={disabled}
          tabIndex={-1}
          onPointerDown={(event) => {
            if (event.button !== 0 || !event.isPrimary) {
              return;
            }
            event.currentTarget.setPointerCapture(event.pointerId);
            window.addEventListener('blur', stop);
            repeated.current = false;
            const repeat = () => {
              repeated.current = true;
              latest.current();
              timer.current = window.setTimeout(repeat, 95);
            };
            timer.current = window.setTimeout(repeat, 400);
          }}
          onLostPointerCapture={stop}
          onPointerCancel={stop}
          onPointerUp={stop}
          onClick={(event) => {
            if (!repeated.current || event.detail === 0) {
              change();
            }
          }}
        >
          <Icon aria-hidden="true" className="size-3.5" />
        </Button>
      }
    />
  );
}

export const InputNumber: React.ForwardRefExoticComponent<
  InputNumberProps & React.RefAttributes<HTMLInputElement>
> = forwardRef<HTMLInputElement, InputNumberProps>(function InputNumber(
  {
    className,
    variant,
    unit,
    stepBase,
    resolveStep,
    value,
    defaultValue,
    onChange,
    onKeyDown,
    step = 1,
    min,
    max,
    controls = true,
    keyboard = true,
    ...props
  },
  ref,
) {
  const [local, setLocal] = useState<ValueType | null>(defaultValue ?? null);
  const current = value === undefined ? local : value;
  const reduced = useMediaQuery('(prefers-reduced-motion: reduce)');
  const field = useRef<HTMLDivElement>(null);
  const [slide, setSlide] = useState<Slide>();
  const [announced, setAnnounced] = useState<ValueType>();
  const locked = Boolean(props.disabled || props.readOnly);
  const empty = current == null || current === '';
  const fallback = Number(props.placeholder);
  const start = empty ? (stepBase ?? (Number.isFinite(fallback) ? fallback : 0)) : current;
  const number = decimal(start);
  const lower = min == null ? undefined : decimal(min);
  const upper = max == null ? undefined : decimal(max);
  const moving = !reduced && slide?.to === current && !empty;
  useEffect(() => {
    if (!slide) {
      return;
    }
    const timer = window.setTimeout(() => setSlide(undefined), 210);
    return () => window.clearTimeout(timer);
  }, [slide]);

  function update(next: ValueType | null) {
    if (value === undefined) {
      setLocal(next);
    }
    onChange?.(next);
  }

  function change(count: number, target?: ValueType) {
    if (locked) {
      return;
    }
    const offset = decimal(step).multi(count);
    let next = target == null ? number.add(offset.toString()) : decimal(target);
    if (resolveStep) {
      next = decimal(resolveStep(next.toNumber(), number.toNumber()));
    }
    if (upper && upper.lessEquals(next)) next = upper;
    if (lower && next.lessEquals(lower)) next = lower;
    const { precision } = props;
    if (precision != null && precision >= 0 && !next.isInvalidate()) {
      next = decimal(toFixed(next.toString(), '.', precision));
      // Round inward when the bound has more decimal places than the field displays.
      const unit = precision === 0 ? '1' : `0.${'0'.repeat(precision - 1)}1`;
      if (upper && !next.lessEquals(upper)) next = next.add(`-${unit}`);
      if (lower && !lower.lessEquals(next)) next = next.add(unit);
      if (upper && !next.lessEquals(upper)) return;
    }
    if (next.isInvalidate() || (!empty && next.equals(number))) {
      return;
    }
    const result = props.stringMode ? next.toString() : next.toNumber();
    if (typeof result === 'number' && !Number.isFinite(result)) return;
    const up = number.lessEquals(next);
    const input = field.current?.querySelector('input');
    // A focused spinbutton already announces its value. Touch controls leave it unfocused.
    setAnnounced(input === document.activeElement ? undefined : result);
    if (input && (!empty || stepBase != null) && !reduced) {
      setSlide({
        input,
        from: input.value || String(start),
        to: result,
        direction: up ? 1 : -1,
      });
    }
    update(result);
    props.onStep?.(result, { type: up ? 'up' : 'down', offset: offset.toNumber() });
  }

  const option = variant === 'option';
  return (
    <div
      className={cn(
        'border-border-control text-text-primary has-[input:focus-visible]:ring-focus-control flex h-9 w-full items-center rounded-md border bg-transparent px-1 text-sm tabular-nums has-[input:focus-visible]:ring-2',
        props.disabled && [
          'cursor-not-allowed opacity-50',
          disabledWithinFillClasses,
          disabledWithinPartsClasses,
        ],
        variant === 'field' && 'rounded-lg',
        option && 'h-7 w-24 shrink-0 px-0',
        className,
      )}
    >
      {controls && (
        <StepButton
          up={false}
          disabled={locked || (!empty && lower != null && number.lessEquals(lower))}
          change={() => change(-1)}
        />
      )}
      <div ref={field} data-number-field="" className="relative min-w-0 flex-1" dir="ltr">
        <RCInputNumber
          {...props}
          ref={ref}
          value={current}
          min={min}
          max={max}
          step={step}
          className={moving ? 'opacity-0' : undefined}
          controls={false}
          keyboard={false}
          onChange={(next) => {
            setSlide(undefined);
            setAnnounced(undefined);
            update(next);
          }}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (!keyboard || locked || event.defaultPrevented || event.nativeEvent.isComposing) {
              return;
            }
            const counts: Record<string, number> = {
              ArrowUp: 1,
              ArrowDown: -1,
              PageUp: 10,
              PageDown: -10,
            };
            const bounds: Record<string, ValueType | undefined> = { Home: min, End: max };
            const target = bounds[event.key];
            if (target != null || counts[event.key] != null) {
              event.preventDefault();
              change(counts[event.key] ?? 0, target);
            } else {
              setSlide(undefined);
            }
          }}
        />
        {moving && <Digits {...slide} />}
        <span aria-live="polite" aria-atomic="true" className="sr-only">
          {!empty && announced === current ? announced : null}
        </span>
      </div>
      {unit && (
        <span aria-hidden="true" className="me-1">
          {unit}
        </span>
      )}
      {controls && (
        <StepButton
          up
          disabled={locked || (!empty && upper != null && upper.lessEquals(number))}
          change={() => change(1)}
        />
      )}
    </div>
  );
});
