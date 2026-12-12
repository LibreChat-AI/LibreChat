import { Table, TableRow, TableBody, TableCell, TableHead, TableHeader } from '@librechat/client';
import type { TInsightsModel, TInsightsReplies, TInsightsResponse } from 'librechat-data-provider';
import type { TranslationKeys } from '~/hooks';
import { currency, currencyDigits, exact } from './format';
import { useLocalize } from '~/hooks';
import Card, { Quiet } from './Card';
import Truncated from './Truncated';

const columns: Array<{ label: TranslationKeys; field: keyof TInsightsReplies }> = [
  { label: 'com_insights_responses', field: 'responses' },
  { label: 'com_insights_completed', field: 'completedResponses' },
  { label: 'com_insights_failed', field: 'failedResponses' },
  { label: 'com_insights_interrupted', field: 'interruptedResponses' },
  { label: 'com_insights_thumbs_up', field: 'thumbsUp' },
  { label: 'com_insights_thumbs_down', field: 'thumbsDown' },
];

function Figure({ children }: { children: string }) {
  return (
    <TableCell size="dense" className="text-end">
      <span className="tabular-nums">{children}</span>
    </TableCell>
  );
}

function Row({ model, locale }: { model: TInsightsModel; locale: string }) {
  const localize = useLocalize();
  return (
    <TableRow>
      <TableCell size="dense">
        <Truncated
          text={model.model || localize('com_insights_unknown')}
          className="text-text-primary"
        />
      </TableCell>
      {columns.map(({ field }) => (
        <Figure key={field}>{exact(model.replies?.[field] ?? 0, locale)}</Figure>
      ))}
      <Figure>{exact(model.totalTokens, locale)}</Figure>
      <Figure>
        {model.cost == null ? '–' : currency(model.cost, locale, currencyDigits(model.cost))}
      </Figure>
    </TableRow>
  );
}

export default function Models({ data, locale }: { data: TInsightsResponse; locale: string }) {
  const localize = useLocalize();
  const labels = [
    ...columns.map(({ label }) => label),
    'com_insights_total_tokens' as const,
    'com_insights_cost' as const,
  ];

  return (
    <Card
      title={localize('com_insights_models')}
      description={localize('com_insights_models_definition')}
    >
      {data.models.length === 0 ? (
        <Quiet>{localize('com_insights_empty_period')}</Quiet>
      ) : (
        <div className="-mx-4 -mb-4 overflow-x-auto @xl/insights:-mx-5 @xl/insights:-mb-5">
          <Table unwrapped className="min-w-[64rem] table-fixed">
            <TableHeader filled={false}>
              <TableRow>
                <TableHead size="compact" className="w-56">
                  {localize('com_insights_model')}
                </TableHead>
                {labels.map((label) => (
                  <TableHead key={label} size="compact" className="text-end">
                    {localize(label)}
                  </TableHead>
                ))}
              </TableRow>
            </TableHeader>
            <TableBody>
              {data.models.map((model) => (
                <Row key={model.model} model={model} locale={locale} />
              ))}
            </TableBody>
          </Table>
        </div>
      )}
    </Card>
  );
}
