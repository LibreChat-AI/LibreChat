import { Button } from '@librechat/client';
import { useLocalize } from '~/hooks';

type Props = {
  page: number;
  hasMore: boolean;
  busy: boolean;
  onChange: (page: number) => void;
};

export default function Pager({ page, hasMore, busy, onChange }: Props) {
  const localize = useLocalize();
  return (
    <div className="flex items-center justify-between gap-2">
      <span>{localize('com_ui_usage_page', { page })}</span>
      <div className="flex gap-2">
        <Button
          variant="outline"
          size="sm"
          disabled={busy || page <= 1}
          onClick={() => onChange(page - 1)}
        >
          {localize('com_ui_prev')}
        </Button>
        <Button
          variant="outline"
          size="sm"
          disabled={busy || !hasMore}
          onClick={() => onChange(page + 1)}
        >
          {localize('com_ui_next')}
        </Button>
      </div>
    </div>
  );
}
