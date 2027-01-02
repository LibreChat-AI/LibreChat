import { useLocalize } from '@librechat/client';
import { Container, Text } from '@clickhouse/click-ui';
import type { ReactElement } from 'react';
import type { QueryMetrics } from './types';
import { formatBytes, formatElapsed } from './format';

export function Metrics({
  metrics: { elapsed, rowsRead, bytesRead, totalRows },
}: {
  metrics: QueryMetrics;
}): ReactElement {
  const localize = useLocalize();
  const rows = rowsRead?.toLocaleString();
  return (
    <Container
      orientation="horizontal"
      padding="none"
      gap="md"
      justifyContent="end"
      wrap="wrap"
      grow="1"
      fillWidth={false}
      isResponsive={false}
    >
      {elapsed !== undefined && (
        <Text color="muted" size="xs">
          {localize('com_ch_label_elapsed', { value: formatElapsed(elapsed) })}
        </Text>
      )}
      {rows !== undefined && (
        <Text color="muted" size="xs">
          {bytesRead !== undefined
            ? localize('com_ch_label_read_bytes', { rows, bytes: formatBytes(bytesRead) })
            : localize('com_ch_label_read', { rows })}
        </Text>
      )}
      {totalRows !== undefined && rows === undefined && (
        <Text color="muted" size="xs">
          {localize(totalRows === 1 ? 'com_ch_label_row' : 'com_ch_label_rows', {
            count: totalRows,
          })}
        </Text>
      )}
    </Container>
  );
}
