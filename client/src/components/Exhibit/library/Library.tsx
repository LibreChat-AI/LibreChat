import { useCallback, useEffect, useId, useRef, useState } from 'react';
import { FilterInput } from '@librechat/client';
import { useSearchParams } from 'react-router-dom';
import type { LibraryTab } from './List';
import WorkspaceTabs from '~/components/Workspace/Tabs';
import { PanelHeader } from '~/components/ui';
import useLocalize from '~/hooks/useLocalize';
import List from './List';

/** As long as a title can be. The server refuses a longer search. */
const MAX_QUERY = 200;
/** Between the last key and the request. */
const PAUSE_MS = 250;

const isTab = (value: string | null): value is LibraryTab =>
  value === 'mine' || value === 'shared' || value === 'archived';

/** The artifacts a person can open. The tab and the search are in the address, to come back to. */
export default function Library() {
  const localize = useLocalize();
  const titleId = useId();
  const searchId = useId();
  const [params, setParams] = useSearchParams();
  const asked = params.get('tab');
  const tab = isTab(asked) ? asked : 'mine';
  const query = (params.get('q') ?? '').slice(0, MAX_QUERY);
  const [text, setText] = useState(query);

  const change = useCallback(
    (name: 'tab' | 'q', value: string) =>
      setParams(
        (previous) => {
          const next = new URLSearchParams(previous);
          if (value) {
            next.set(name, value);
          } else {
            next.delete(name);
          }
          return next;
        },
        { replace: true },
      ),
    [setParams],
  );

  /** The address can also change by itself, when someone goes back or uses the sidebar. */
  const known = useRef(query);
  useEffect(() => {
    if (query !== known.current) {
      known.current = query;
      setText(query);
    }
  }, [query]);

  useEffect(() => {
    const wanted = text.trim();
    if (wanted === known.current) {
      return;
    }
    const timer = setTimeout(() => {
      known.current = wanted;
      change('q', wanted);
    }, PAUSE_MS);
    return () => clearTimeout(timer);
  }, [text, change]);

  const clear = () => {
    known.current = '';
    setText('');
    change('q', '');
  };

  return (
    <section aria-labelledby={titleId} className="flex h-full min-h-0 flex-col">
      <PanelHeader
        titleId={titleId}
        title={localize('com_ui_exhibits')}
        search={
          <div role="search" className="flex min-w-0 flex-1 items-center">
            <FilterInput
              value={text}
              inputId={searchId}
              maxLength={MAX_QUERY}
              className="min-w-0"
              containerClassName="min-w-0 flex-1"
              label={localize('com_ui_exhibits_search')}
              onChange={(event) => setText(event.target.value)}
            />
          </div>
        }
      />
      <WorkspaceTabs
        selected={tab}
        label={localize('com_ui_exhibits')}
        onSelect={(next: LibraryTab) => change('tab', next === 'mine' ? '' : next)}
        tabs={[
          { id: 'mine', label: localize('com_ui_mine') },
          { id: 'shared', label: localize('com_ui_exhibits_shared') },
          { id: 'archived', label: localize('com_ui_archived') },
        ]}
      >
        <List key={tab} tab={tab} query={query} onClear={clear} />
      </WorkspaceTabs>
    </section>
  );
}
