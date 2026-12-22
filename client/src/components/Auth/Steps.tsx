import { cn } from '~/utils';

/** How far through a multi-step flow the user is: one bar per step, filled up to the current one. */
export default function Steps({
  current,
  total,
  label,
}: {
  current: number;
  total: number;
  label: string;
}) {
  return (
    <div role="img" aria-label={label} className="flex items-center gap-1.5">
      {Array.from({ length: total }, (_, index) => (
        <span
          key={index}
          className={cn(
            'h-1 w-7 rounded-full',
            index < current ? 'bg-text-primary' : 'bg-border-medium',
          )}
        />
      ))}
    </div>
  );
}
