import { cn } from '~/utils';

const surfaces = {
  page: { top: 'from-surface-primary-alt', bottom: 'from-surface-primary-alt' },
  sidebar: { top: 'from-surface-sidebar', bottom: 'from-surface-sidebar' },
} as const;

/**
 * The fades at the edges of a scroll container: a list that continues past either edge
 * says so without a scrollbar having to appear, and the rows meet the header above them
 * without a hard line. The parent positions them, so it needs `relative`.
 */
export default function EdgeFades({
  above,
  below,
  surface,
}: {
  above: boolean;
  below: boolean;
  surface: keyof typeof surfaces;
}) {
  const fade =
    'pointer-events-none absolute inset-x-0 to-transparent transition-opacity duration-200 motion-reduce:transition-none';
  return (
    <>
      <div
        aria-hidden="true"
        className={cn(
          fade,
          'top-0 h-6 bg-gradient-to-b',
          surfaces[surface].top,
          above ? 'opacity-100' : 'opacity-0',
        )}
      />
      <div
        aria-hidden="true"
        className={cn(
          fade,
          'bottom-0 h-8 bg-gradient-to-t',
          surfaces[surface].bottom,
          below ? 'opacity-100' : 'opacity-0',
        )}
      />
    </>
  );
}
