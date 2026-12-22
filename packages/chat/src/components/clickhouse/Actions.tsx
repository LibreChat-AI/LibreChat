import type { ComponentType, ReactElement } from 'react';
import type { ClickHouseQueryActionsProps } from './types';
import { Boundary } from './Boundary';

/** The host's actions for a query. One that throws is left out, also where the card already is. */
export function QueryActions({
  render: Actions,
  query,
  params,
}: ClickHouseQueryActionsProps & {
  render: ComponentType<ClickHouseQueryActionsProps>;
}): ReactElement {
  return (
    <Boundary fallback={null} resetKey={query}>
      <Actions query={query} params={params} />
    </Boundary>
  );
}
