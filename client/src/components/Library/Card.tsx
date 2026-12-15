import { Link } from 'react-router-dom';
import type { PublishedArtifact } from 'librechat-data-provider';
import { TYPE_LABELS } from './labels';
import { useLocalize } from '~/hooks';
import { cn } from '~/utils';

/** One item in the library list: title, type, author, date and description. */
export default function Card({ item }: { item: PublishedArtifact }) {
  const localize = useLocalize();
  const date = new Date(item.updatedAt).toLocaleDateString(undefined, { dateStyle: 'medium' });
  const meta = [localize(TYPE_LABELS[item.type]), item.authorName, date].filter(Boolean);

  return (
    <Link
      to={`/artifacts/${encodeURIComponent(item.id)}`}
      className={cn(
        'bg-surface-tertiary hover:bg-surface-hover flex flex-col gap-1 rounded-xl px-5 py-4',
        'text-text-primary font-normal no-underline',
        'focus-visible:ring-ring-primary transition-colors focus-visible:ring-2 focus-visible:outline-none',
        'motion-reduce:transition-none',
      )}
      data-testid="library-item"
    >
      <span className="text-text-primary line-clamp-2 text-base font-semibold">{item.title}</span>
      <span className="text-text-secondary text-sm">{meta.join(' · ')}</span>
      {item.description && (
        <span className="text-text-secondary line-clamp-2 text-sm">{item.description}</span>
      )}
    </Link>
  );
}
