import { memo, useEffect, useLayoutEffect, useRef, useState, useMemo, useCallback } from 'react';
import { useAtom, useAtomValue } from 'jotai';
import { ChevronDown, ChevronUp, TextQuote, X } from 'lucide-react';
import { BashCall, DiffView, PreviewedToolCallPart } from '@librechat/chat/components';
import {
  Radio,
  IconButton,
  TooltipAnchor,
  Button,
  InfoHoverCard,
  useFocusTrap,
  cn,
} from '@librechat/client';
import {
  MessageContext,
  RecoveredContext,
  useToolContentPending,
  useToolContentRequest,
  messageAttachmentsMapAtom,
} from '@librechat/chat/react';
import type { StoredContentPart } from 'librechat-data-provider';
import type { ReactNode } from 'react';
import type { Change, ChangedFile, Command, Work } from './work';
import { filterAttachmentsForPart, mapAttachments } from '~/utils/map';
import { countLines, fullChange, fullCommand } from './work';
import { reviewAtom, REVIEW_ID } from './state';
import { writerAtom, passage } from './quote';
import { useLocalize } from '~/hooks';
import { Filename } from './Entry';

type Ask = (key: string, item: Change | Command, fix?: boolean) => void;
type Loaded = (key: string, item: Change | Command) => void;

/** An open chat holds only the start of a long call. This is where the rest is asked for. */
function Stored({
  item,
  conversationId,
  children,
}: {
  item: Change | Command;
  conversationId?: string;
  children: (part?: StoredContentPart) => ReactNode;
}) {
  const { messageId, preview } = item;
  const partIndex = preview?.index;
  const message = useMemo(
    () => ({ messageId, conversationId, partIndex, isExpanded: true }),
    [messageId, conversationId, partIndex],
  );
  if (!preview) return <>{children()}</>;
  return (
    <MessageContext.Provider value={message}>
      <PreviewedToolCallPart part={preview.part}>{children}</PreviewedToolCallPart>
    </MessageContext.Provider>
  );
}

/** True once the element came near what can be seen, so a long list does not load all at once. */
function useReached<T extends Element>(enabled: boolean) {
  const ref = useRef<T>(null);
  const [reached, setReached] = useState(false);
  useEffect(() => {
    const node = ref.current;
    if (!enabled || reached || !node) return;
    if (typeof IntersectionObserver === 'undefined') {
      setReached(true);
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setReached(true);
      },
      { rootMargin: '400px 0px' },
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [enabled, reached]);
  return [ref, reached] as const;
}

function QuoteButton({ command, ask }: { command?: boolean; ask: () => void }) {
  const localize = useLocalize();
  const label = localize(command ? 'com_ui_work_ask_command' : 'com_ui_work_ask');
  return (
    <span className="touch:opacity-100 opacity-0 group-focus-within/entry:opacity-100 group-hover/entry:opacity-100">
      <TooltipAnchor
        description={label + ' (A)'}
        render={
          <IconButton
            variant="ghost"
            size="sm"
            label={label}
            aria-keyshortcuts="A"
            onMouseDown={(event) => event.preventDefault()}
            onClick={ask}
          >
            <TextQuote className="size-4" aria-hidden="true" />
          </IconButton>
        }
      />
    </span>
  );
}

type BodyProps = {
  change: Change;
  /** Its place in the panel, for one that can be quoted. */
  id?: string;
  loaded: Loaded;
  ask?: () => void;
  conversationId?: string;
};

function ChangeBody({ conversationId, ...props }: BodyProps) {
  const { change } = props;
  const [ref, reached] = useReached<HTMLDivElement>(change.preview != null);
  return (
    <div ref={ref}>
      <Stored item={change} conversationId={conversationId}>
        {(part) => <ChangeLines {...props} part={part} reached={reached} />}
      </Stored>
    </div>
  );
}

function ChangeLines({
  change: held,
  id,
  part,
  loaded,
  reached,
  ask,
}: Omit<BodyProps, 'conversationId'> & { part?: StoredContentPart; reached: boolean }) {
  const localize = useLocalize();
  const [full, setFull] = useState(false);
  const pending = useToolContentPending();
  useToolContentRequest(reached);
  const change = useMemo(
    () => (part && !pending ? fullChange(held, part) : held),
    [held, part, pending],
  );
  useEffect(() => {
    if (id && change !== held) loaded(id, change);
  }, [id, change, held, loaded]);
  const { parsed, state, places } = change;
  let status = '';
  if (state === 'failed') status = localize('com_ui_work_not_applied');
  else if (state === 'waiting') status = localize('com_ui_work_waiting');
  else if (places == null) status = localize('com_ui_work_several');
  else if (places > 1) status = localize('com_ui_work_places', { 0: String(places) });
  const cut = parsed.lines.length > 120 && !full;
  return (
    <>
      <div className="flex min-h-8 items-center gap-2 ps-2">
        <h4 className="min-w-0 flex-1 text-sm break-words">
          {change.title || change.path}
          {status && <span className="text-text-secondary ms-2 text-xs">{status}</span>}
        </h4>
        {ask && <QuoteButton ask={ask} />}
      </div>
      {state !== 'failed' && (
        <>
          <DiffView
            parsed={cut ? { ...parsed, lines: parsed.lines.slice(0, 40) } : parsed}
            frame="page"
          />
          {cut && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={(event) => {
                event.currentTarget
                  .closest<HTMLElement>('[data-review-item]')
                  ?.focus({ preventScroll: true });
                setFull(true);
              }}
            >
              {localize('com_ui_work_all_lines', { 0: String(parsed.lines.length) })}
            </Button>
          )}
        </>
      )}
    </>
  );
}

function entry(current: boolean) {
  return cn(
    'group/entry relative scroll-mt-12 rounded-lg focus-visible:outline-none',
    current &&
      'before:bg-text-primary before:absolute before:inset-y-0 before:-start-1.5 before:w-0.5 before:rounded-full',
  );
}

type CallProps = { id: string; command: Command; current: boolean; loaded: Loaded };

function CommandCall({
  conversationId,
  ...props
}: CallProps & {
  conversationId?: string;
}) {
  return (
    <Stored item={props.command} conversationId={conversationId}>
      {(part) => <CommandRow {...props} part={part} />}
    </Stored>
  );
}

function CommandRow({
  id,
  command: held,
  current,
  loaded,
  part,
}: CallProps & { part?: StoredContentPart }) {
  const pending = useToolContentPending();
  useToolContentRequest(current);
  const command = useMemo(
    () => (part && !pending ? fullCommand(held, part) : held),
    [held, part, pending],
  );
  useEffect(() => {
    if (command !== held) loaded(id, command);
  }, [id, command, held, loaded]);
  const { call, failed } = command;
  const streamed = useAtomValue(messageAttachmentsMapAtom)[command.messageId];
  /** A command in the background reports its end beside the reply. Its row goes by another id here. */
  const attachments = useMemo(
    () =>
      filterAttachmentsForPart(
        mapAttachments(streamed ?? [])[command.id],
        undefined,
        call.stepId,
      )?.map((attachment) => ({ ...attachment, toolCallId: id })),
    [streamed, command.id, call.stepId, id],
  );
  return (
    <BashCall
      args={call.args}
      toolCallId={id}
      output={call.output ?? ''}
      executor={call.executor}
      attachments={attachments}
      backgrounded={call.backgrounded}
      backgroundCancelled={call.backgroundTask?.cancelled === true}
      runStepDurationMs={call.runStepDurationMs}
      runStepStatus={failed ? 'failed' : call.runStepStatus}
      isSubmitting={false}
      initialProgress={1}
      hideAttachments
    />
  );
}

type Item = { key: string; change: Change };
function changes(file: ChangedFile) {
  const rows: Item[] = [];
  const previous: Change[] = [];
  file.changes.forEach((change, n) => {
    if (change.retried) previous.push(change);
    else rows.push({ key: JSON.stringify([change.messageId, change.id, n]), change });
  });
  return { file, rows, previous };
}

function FileGroup({
  group,
  ask,
  many,
  selected,
  focus,
  full,
  loaded,
  conversationId,
}: {
  ask?: Ask;
  full: ReadonlyMap<string, Change | Command>;
  loaded: Loaded;
  conversationId?: string;
  group: ReturnType<typeof changes>;
  many: boolean;
  selected: string | undefined;
  focus: (key: string) => void;
}) {
  const localize = useLocalize();
  const { rows, previous } = group;
  const file = useMemo(() => {
    const changes = rows.map(({ key, change }) => {
      const stored = change.preview && full.get(key);
      return stored && 'path' in stored ? stored : change;
    });
    return { ...group.file, ...countLines(changes) };
  }, [group.file, rows, full]);
  const [expanded, setExpanded] = useState(!many);
  const [history, setHistory] = useState(false);
  const active = rows.some((row) => row.key === selected);
  const open = !many || expanded || active;
  const name = <Filename file={file} />;
  return (
    <section aria-label={file.path}>
      <h3 className="bg-surface-primary-alt sticky top-0 z-[1] text-sm">
        {many ? (
          <Button
            variant="ghost"
            type="button"
            size="sm"
            className="touch:min-h-11 h-auto min-h-9 w-full"
            aria-expanded={open}
            onClick={() => {
              if (active) focus('');
              setExpanded(!open);
            }}
          >
            {name}
            <ChevronDown
              className={cn('size-4 shrink-0', open && 'rotate-180')}
              aria-hidden="true"
            />
          </Button>
        ) : (
          <span className="flex min-h-9 items-center gap-2 px-2 py-1 font-medium">{name}</span>
        )}
      </h3>
      {open && (
        <>
          {rows.map(({ key, change }) => (
            <article
              key={key}
              tabIndex={-1}
              aria-label={change.title || change.path}
              aria-current={selected === key || undefined}
              data-review-item={key}
              onFocus={() => focus(key)}
              onClick={() => focus(key)}
              className={entry(selected === key)}
            >
              <ChangeBody
                id={key}
                change={change}
                loaded={loaded}
                conversationId={conversationId}
                ask={ask && (() => ask(key, change))}
              />
            </article>
          ))}
          {!!previous.length && (
            <>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                aria-expanded={history}
                onClick={() => setHistory(!history)}
              >
                <ChevronDown className={cn('size-4', history && 'rotate-180')} aria-hidden="true" />
                {localize('com_ui_work_attempts', { count: previous.length })}
              </Button>
              {history &&
                previous.map((change, n) => (
                  <ChangeBody
                    key={n}
                    change={change}
                    loaded={loaded}
                    conversationId={conversationId}
                  />
                ))}
            </>
          )}
        </>
      )}
    </section>
  );
}

function Review({
  work,
  sheet,
  path,
  conversationId,
}: {
  work: Work;
  sheet: boolean;
  path?: string;
  conversationId?: string;
}) {
  const writer = useAtomValue(writerAtom);
  const localize = useLocalize();
  const [review, setReview] = useAtom(reviewAtom);
  const opener = review?.opener;
  const close = useCallback(() => {
    setReview(null);
    requestAnimationFrame(() => {
      const target = opener?.isConnected ? opener : document.getElementById('changes-trigger');
      target?.focus({ preventScroll: true });
    });
  }, [opener, setReview]);
  const root = useRef<HTMLElement | null>(null);
  const body = useRef<HTMLDivElement>(null);
  const [selected, select] = useState<string>();
  const [commands, showCommands] = useState(false);
  /** What was loaded in place of a shortened copy, for the counts and for a quote. */
  const [full, setFull] = useState<ReadonlyMap<string, Change | Command>>(() => new Map());
  const loaded = useCallback<Loaded>(
    (key, item) => setFull((items) => new Map(items).set(key, item)),
    [],
  );
  const hasCommands = work.commands.length > 0;
  const shell = commands && hasCommands;
  const files = useMemo(() => work.files.map(changes), [work.files]);
  const calls = useMemo(
    () =>
      work.commands.map((command, n) => ({
        command,
        key: JSON.stringify([command.messageId, command.id, n]),
      })),
    [work.commands],
  );
  const calm = useMemo(
    () => new Set(calls.filter(({ command }) => command.recovered).map(({ key }) => key)),
    [calls],
  );
  const entries = useMemo(
    () => (shell ? calls : files.flatMap((group) => group.rows)),
    [shell, calls, files],
  );
  const position = selected ? entries.findIndex(({ key }) => key === selected) : -1;
  const [destination, setDestination] = useState<string>();
  const move = (by: number) => {
    const key = entries[Math.min(entries.length - 1, Math.max(0, position + by))]?.key;
    if (key) {
      select(key);
      setDestination(key);
    }
  };
  useFocusTrap(root, sheet, close);
  useEffect(() => {
    if (!root.current?.contains(document.activeElement))
      root.current?.focus({ preventScroll: true });
  }, [sheet]);
  // Streaming more files or retrying an edit should not reset the reader's tab or scroll position.
  const initial = useRef(files.length <= 15 ? files[0]?.rows[0]?.key : undefined);
  const filesRef = useRef(files);
  filesRef.current = files;
  useLayoutEffect(() => {
    const first =
      filesRef.current.find((group) => group.file.path === path)?.rows[0]?.key ?? initial.current;
    showCommands(false);
    select(first);
    setDestination(first);
    // Every click in the session rail is a request of its own, also for the same file.
  }, [path, review]);
  useLayoutEffect(() => {
    if (selected == null || position >= 0) return;
    if (shell) {
      select(calls[0]?.key);
      return;
    }
    select(files.length <= 15 ? files[0]?.rows[0]?.key : undefined);
  }, [selected, position, shell, calls, files]);
  useLayoutEffect(() => {
    if (!destination || !body.current) return;
    for (const node of body.current.querySelectorAll<HTMLElement>('[data-review-item]')) {
      if (node.dataset.reviewItem !== destination) continue;
      node.focus({ preventScroll: true });
      node.scrollIntoView?.({ block: 'nearest' });
      break;
    }
    setDestination(undefined);
  }, [destination]);
  const current = entries[position];
  const marked = current && ('change' in current ? current.change : current.command);
  const fix = marked && 'command' in marked && marked.failed && !marked.recovered;
  const writable = writer != null && writer.id === conversationId;
  const stage: Ask = (key, item, requestFix = false) => {
    if (!writable) return;
    const range = window.getSelection();
    const anchor = range?.anchorNode;
    const node = anchor instanceof Element ? anchor : anchor?.parentElement;
    const element = node?.closest<HTMLElement>('[data-review-item]');
    const excerpt =
      range &&
      !range.isCollapsed &&
      element?.dataset.reviewItem === key &&
      body.current?.contains(element) &&
      element.contains(range.focusNode)
        ? range.toString().trim()
        : '';
    const source = (item.preview && full.get(key)) ?? item;
    if (writer.add(passage(source, excerpt), requestFix, !sheet) && sheet) close();
  };
  const title = localize(shell ? 'com_ui_work_commands' : 'com_ui_work_changes');
  const controls =
    entries.length > 1 &&
    ([-1, 1] as const).map((by) => {
      const label =
        by < 0
          ? localize(shell ? 'com_ui_work_previous_command' : 'com_ui_work_previous')
          : localize(shell ? 'com_ui_work_next_command' : 'com_ui_work_next');
      const Arrow = by < 0 ? ChevronUp : ChevronDown;
      return (
        <TooltipAnchor
          key={by}
          description={label}
          render={
            <IconButton
              type="button"
              size={sheet ? 'touch' : 'sm'}
              variant="ghost"
              label={label}
              onClick={() => move(by)}
              disabled={by < 0 ? position <= 0 : position === entries.length - 1}
            />
          }
        >
          <Arrow className="size-4" aria-hidden="true" />
        </TooltipAnchor>
      );
    });
  return (
    <aside
      tabIndex={-1}
      ref={root}
      id={REVIEW_ID}
      data-testid="work-review"
      role={sheet ? 'dialog' : undefined}
      aria-modal={sheet || undefined}
      aria-label={title}
      className="bg-surface-primary-alt text-text-primary flex h-full w-full flex-col outline-none"
      onKeyDown={(event) => {
        if (
          event.defaultPrevented ||
          event.ctrlKey ||
          event.metaKey ||
          event.altKey ||
          event.nativeEvent.isComposing
        )
          return;
        if (
          !(event.target instanceof HTMLElement) ||
          !event.currentTarget.contains(event.target) ||
          event.target.closest('input, textarea, [contenteditable=true]')
        )
          return;
        if (event.key.toLowerCase() === 'a' && current && marked && writable) {
          event.preventDefault();
          stage(current.key, marked);
          return;
        }
        if (event.key === 'Escape') {
          event.stopPropagation();
          close();
          return;
        }
        if (event.key === 'j' || event.key === 'k') {
          event.preventDefault();
          move(event.key === 'j' ? 1 : -1);
        }
      }}
    >
      <div
        className={cn('flex shrink-0 items-center gap-1 ps-3 pe-2', sheet ? 'h-16' : 'h-[3.25rem]')}
      >
        {hasCommands ? (
          <div className="min-w-0 flex-1">
            <Radio
              size={sheet ? 'lg' : 'sm'}
              aria-label={title}
              value={shell ? 'commands' : 'changes'}
              options={[
                { value: 'changes', label: localize('com_ui_work_changes') },
                { value: 'commands', label: localize('com_ui_work_commands') },
              ]}
              onChange={(value) => {
                showCommands(value === 'commands');
                select(undefined);
                if (body.current) body.current.scrollTop = 0;
              }}
            />
          </div>
        ) : (
          <h2 className="min-w-0 flex-1 ps-1 text-sm font-semibold">{title}</h2>
        )}
        {!sheet && controls}
        <TooltipAnchor
          description={localize('com_ui_work_close')}
          render={
            <IconButton
              label={localize('com_ui_work_close')}
              size={sheet ? 'touch' : 'sm'}
              variant="ghost"
              type="button"
              onClick={close}
            />
          }
        >
          <X className="size-4" aria-hidden="true" />
        </TooltipAnchor>
      </div>
      {!shell && hasCommands && (
        <div className="text-text-secondary flex items-center gap-1 px-4 pb-2 text-xs">
          {localize('com_ui_work_note')}
          <InfoHoverCard
            label={localize('com_ui_more_info')}
            icon="info"
            text={localize('com_ui_work_note_info')}
          />
        </div>
      )}
      <div ref={body} className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2 pb-6">
        {shell ? (
          <RecoveredContext.Provider value={calm}>
            {calls.map(({ key, command }) => (
              <div
                key={key}
                className={cn(entry(selected === key), 'flex items-start gap-2 ps-2')}
                aria-current={selected === key || undefined}
                tabIndex={-1}
                data-review-item={key}
                onFocus={() => select(key)}
                onClick={() => select(key)}
              >
                <div className="min-w-0 flex-1">
                  <CommandCall
                    id={key}
                    command={command}
                    current={selected === key}
                    loaded={loaded}
                    conversationId={conversationId}
                  />
                </div>
                {!sheet && writable && <QuoteButton command ask={() => stage(key, command)} />}
              </div>
            ))}
          </RecoveredContext.Provider>
        ) : (
          <div className={files.length <= 15 ? 'space-y-4' : undefined}>
            {files.map((group) => (
              <FileGroup
                key={group.file.path}
                group={group}
                ask={!sheet && writable ? stage : undefined}
                many={files.length > 15}
                selected={selected}
                focus={select}
                full={full}
                loaded={loaded}
                conversationId={conversationId}
              />
            ))}
          </div>
        )}
      </div>
      {sheet && (
        <div className="flex items-center gap-1 p-2">
          {controls}
          {writable && (
            <Button
              type="button"
              variant={fix ? 'submit' : 'outline-tray'}
              size="compact-touch"
              className="touch:min-h-11 ms-auto"
              disabled={!marked}
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => current && marked && stage(current.key, marked, !!fix)}
            >
              {!fix && <TextQuote className="size-4" aria-hidden="true" />}
              {fix
                ? localize('com_ui_work_fix')
                : localize(shell ? 'com_ui_work_ask_command' : 'com_ui_work_ask')}
            </Button>
          )}
        </div>
      )}
    </aside>
  );
}
export default memo(Review);
