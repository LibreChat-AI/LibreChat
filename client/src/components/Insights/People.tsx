import { useMemo, useState } from 'react';
import {
  SectionIcons,
  EmptyState,
  Avatar,
  stripedBar,
  Radio,
  Table,
  TableRow,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
} from '@librechat/client';
import type { TUser, TInsightsUser, TInsightsResponse } from 'librechat-data-provider';
import { compact, exact, percent } from './format';
import { formatDateWithFormatter } from './dates';
import { useLocalize } from '~/hooks';
import Truncated from './Truncated';
import { cn } from '~/utils';
import Card from './Card';

type View = 'top' | 'quiet';

function Person({ user }: { user: Pick<TInsightsUser, 'name' | 'email'> }) {
  const localize = useLocalize();
  const name = user.name.trim() || localize('com_insights_unknown_user');
  return (
    <span className="flex min-w-0 items-center gap-3">
      <Avatar variant="neutral" user={{ name, email: user.email } as TUser} size={28} alt="" />
      <span className="flex min-w-0 flex-col">
        <Truncated text={name} className="text-text-primary text-sm font-medium" />
        {user.email && (
          <Truncated text={user.email} dir="ltr" className="text-text-secondary text-xs" />
        )}
      </span>
    </span>
  );
}

/** Who used it most, and who has gone quiet. */
export default function People({
  data,
  locale,
  dense = false,
}: {
  data: TInsightsResponse;
  locale: string;
  dense?: boolean;
}) {
  const localize = useLocalize();
  const [view, setView] = useState<View>('top');
  const dates = useMemo(
    () => new Intl.DateTimeFormat(locale, { month: 'short', day: 'numeric' }),
    [locale],
  );
  const quiet = view === 'quiet';
  const rows = (quiet ? data.churnedUsers : data.topUsers).slice(0, dense ? 5 : 8);
  const total = Math.max(1, data.summary.totalMessages);

  return (
    <Card
      title={localize('com_insights_people')}
      action={
        <Radio
          size="sm"
          value={view}
          onChange={(value) => setView(value as View)}
          aria-label={localize('com_insights_people')}
          options={[
            { value: 'top', label: localize('com_insights_top_users') },
            { value: 'quiet', label: localize('com_insights_churned_users') },
          ]}
        />
      }
    >
      {rows.length === 0 ? (
        <EmptyState
          icon={SectionIcons.insights}
          title={localize(quiet ? 'com_insights_no_churn' : 'com_insights_empty_period')}
        />
      ) : (
        <div className="-mx-4 -mb-4 overflow-x-auto @xl/insights:-mx-5 @xl/insights:-mb-5">
          <Table unwrapped className="table-fixed">
            <TableHeader filled={false}>
              <TableRow>
                <TableHead size="compact">{localize('com_insights_user')}</TableHead>
                <TableHead size="compact" className="w-24 text-end">
                  {localize('com_insights_messages')}
                </TableHead>
                {/* A narrow card keeps the person and the count; the rest needs the room. */}
                <TableHead size="compact" className="hidden w-24 text-end @xl/insights:table-cell">
                  {localize('com_insights_chats')}
                </TableHead>
                <TableHead size="compact" className="hidden w-40 @xl/insights:table-cell">
                  {localize(quiet ? 'com_insights_last_seen' : 'com_insights_share')}
                </TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => (
                <TableRow key={row.userId}>
                  <TableCell size="dense">
                    <Person user={row} />
                  </TableCell>
                  <TableCell size="dense" className="text-end">
                    <span className="tabular-nums">{exact(row.messages, locale)}</span>
                  </TableCell>
                  <TableCell size="dense" className="hidden text-end @xl/insights:table-cell">
                    <span className="text-text-secondary tabular-nums">
                      {compact(row.conversations, locale)}
                    </span>
                  </TableCell>
                  <TableCell size="dense" className="hidden @xl/insights:table-cell">
                    {'lastSeen' in row ? (
                      <span className="text-text-secondary whitespace-nowrap">
                        {formatDateWithFormatter(String(row.lastSeen), dates)}
                      </span>
                    ) : (
                      <span className="flex items-center gap-2">
                        <span
                          aria-hidden="true"
                          className="bg-surface-tertiary h-1.5 flex-1 overflow-hidden rounded-full"
                        >
                          <span
                            className={cn(stripedBar, 'text-series-1 block h-full')}
                            style={{
                              width: `${Math.max(row.messages > 0 ? 2 : 0, (row.messages / total) * 100)}%`,
                            }}
                          />
                        </span>
                        <span className="text-text-secondary w-9 text-end text-xs tabular-nums">
                          {percent(row.messages / total, locale)}
                        </span>
                      </span>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}
