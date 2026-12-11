import { useId, useState } from 'react';
import { styled } from 'styled-components';
import type { ToolInfoProps } from '@librechat/chat/components';
import type { KeyboardEvent } from 'react';

/**
 * A host's own body for a query tool, drawn inside the package's tool card: the SQL on one tab,
 * the rows on the other. It styles itself from the chat's theme variables, so it follows the
 * mode and any theme the host passes, and it keeps its tab in its own state.
 */
export function QueryTabs({ args, output }: ToolInfoProps) {
  const id = useId();
  const [tab, setTab] = useState<'query' | 'results'>('query');
  const rows = parseRows(output);
  const tabs = ['query', 'results'] as const;
  const move = (event: KeyboardEvent) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    const next = tab === 'query' ? 'results' : 'query';
    setTab(next);
    document.getElementById(`${id}-${next}`)?.focus();
  };
  return (
    <Box>
      <List role="tablist" aria-label="Query" onKeyDown={move}>
        {tabs.map((name) => (
          <Tab
            key={name}
            id={`${id}-${name}`}
            type="button"
            role="tab"
            aria-selected={tab === name}
            aria-controls={`${id}-${name}-panel`}
            tabIndex={tab === name ? 0 : -1}
            onClick={() => setTab(name)}
          >
            {name === 'query' ? 'Query' : `Results (${rows?.length ?? 0})`}
          </Tab>
        ))}
      </List>
      <div role="tabpanel" id={`${id}-${tab}-panel`} aria-labelledby={`${id}-${tab}`}>
        {tab === 'query' ? (
          <Code>{parseQuery(args)}</Code>
        ) : (
          <Results rows={rows} output={output} />
        )}
      </div>
    </Box>
  );
}

function Results({ rows, output }: { rows?: Record<string, unknown>[]; output?: string | null }) {
  if (!rows || rows.length === 0) return <Code>{output ?? ''}</Code>;
  return <Rows rows={rows} />;
}

function Rows({ rows }: { rows: Record<string, unknown>[] }) {
  const columns = Object.keys(rows[0]);
  return (
    <Table>
      <thead>
        <tr>
          {columns.map((column) => (
            <th key={column}>{column}</th>
          ))}
        </tr>
      </thead>
      <tbody>
        {rows.map((row, index) => (
          <tr key={index}>
            {columns.map((column) => (
              <td key={column}>{String(row[column] ?? '')}</td>
            ))}
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

function parseQuery(args: string): string {
  try {
    const value: unknown = JSON.parse(args);
    if (value && typeof value === 'object' && 'query' in value && typeof value.query === 'string') {
      return value.query;
    }
  } catch {
    /* Not JSON: show the arguments as they came. */
  }
  return args;
}

function parseRows(output: string | null | undefined): Record<string, unknown>[] | undefined {
  try {
    const value: unknown = JSON.parse(output ?? '');
    return Array.isArray(value) && value.every((row) => row && typeof row === 'object')
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

const Box = styled.div`
  color: rgb(var(--text-primary));
  font-size: 0.875rem;
`;

const List = styled.div`
  display: flex;
  gap: 0.25rem;
  border-bottom: 1px solid rgb(var(--border-light));
  padding: 0.25rem 0.5rem 0;
`;

const Tab = styled.button`
  border: 0;
  border-bottom: 2px solid transparent;
  background: none;
  color: rgb(var(--text-secondary));
  font: inherit;
  padding: 0.375rem 0.5rem;
  cursor: pointer;
  &[aria-selected='true'] {
    border-bottom-color: rgb(var(--text-primary));
    color: rgb(var(--text-primary));
    font-weight: 600;
  }
  &:focus-visible {
    outline: 2px solid rgb(var(--text-primary));
    outline-offset: -2px;
    border-radius: var(--theme-radius-md);
  }
`;

const Code = styled.pre`
  margin: 0;
  padding: 0.75rem;
  white-space: pre-wrap;
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
`;

const Table = styled.table`
  width: 100%;
  border-collapse: collapse;
  th,
  td {
    padding: 0.375rem 0.75rem;
    text-align: left;
    border-bottom: 1px solid rgb(var(--border-light));
  }
  th {
    color: rgb(var(--text-secondary));
    font-weight: 600;
  }
`;
