import { Button, CheckboxGlyph } from '@librechat/client';

/**
 * A header setting that is on or off. At rest it is only its check, the size of the header's
 * other icon actions; pointing at it or tabbing to it slides its name out, so the meaning is
 * there the moment it is wanted without the label taking the row.
 */
export default function ExpandingToggle({
  label,
  pressed,
  onPressedChange,
  disabled,
}: {
  label: string;
  pressed: boolean;
  onPressedChange: (pressed: boolean) => void;
  disabled?: boolean;
}) {
  return (
    <Button
      type="button"
      variant="ghost"
      size="bare"
      onClick={() => onPressedChange(!pressed)}
      aria-label={label}
      aria-pressed={pressed}
      disabled={disabled}
      className="group h-8 shrink-0"
    >
      {/* One child, so the check and the name sit flush without the Button's own gap. */}
      <span className="flex items-center">
        {/* The button owns the state through `aria-pressed`; this is the mark, not a
          second control inside it. */}
        <span className="flex size-8 shrink-0 items-center justify-center">
          <CheckboxGlyph checked={pressed} />
        </span>
        <span
          aria-hidden="true"
          className="grid grid-cols-[0fr] transition-all duration-(--resize-dur) ease-(--resize-ease) group-hover:grid-cols-[1fr] group-focus-visible:grid-cols-[1fr] motion-reduce:transition-none"
        >
          <span className="min-w-0 overflow-hidden">
            <span className="block pe-2.5 text-sm whitespace-nowrap opacity-0 transition-opacity duration-200 ease-out group-hover:opacity-100 group-focus-visible:opacity-100 motion-reduce:transition-none">
              {label}
            </span>
          </span>
        </span>
      </span>
    </Button>
  );
}
