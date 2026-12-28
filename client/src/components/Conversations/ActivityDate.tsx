import { cn } from '~/utils';

export default function ActivityDate({
  date,
  className,
}: {
  date: { raw: string; label: string };
  className?: string;
}) {
  return (
    <time
      dateTime={date.raw}
      className={cn(
        'text-text-secondary shrink-0 text-xs whitespace-nowrap tabular-nums',
        className,
      )}
    >
      {date.label}
    </time>
  );
}
