import { useForm } from 'react-hook-form';
import { createStore, Provider } from 'jotai';
import userEvent from '@testing-library/user-event';
import { composerTextareaId } from '@librechat/chat';
import { ContentTypes, dataService } from 'librechat-data-provider';
import { messageAttachmentsMapAtom, pendingQuotesByConvoId } from '@librechat/chat/react';
import type { TAttachment, TMessage } from 'librechat-data-provider';
import type { ChangedFile, Work } from '../work';
import type { ChatFormValues } from '~/common';
import { act, fireEvent, render, screen, waitFor } from 'test/layout-test-utils';
import { installSentinelObserver, reachListEnd } from 'test/sentinel';
import { writerAtom, useWorkWriter } from '../quote';
import { reviewAtom } from '../state';
import { readWork } from '../work';
import Review from '../Review';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return { ...actual, dataService: { ...actual.dataService, getToolCallPart: jest.fn() } };
});
jest.mock('~/hooks', () => ({
  ...jest.requireActual('~/hooks'),
  useLocalize: () => (key: string) => key,
}));

it('opens a file selected in the session list, reveals long edits and reaches the next folded file', async () => {
  const files: ChangedFile[] = Array.from({ length: 16 }, (_, i) => {
    const path = 'file' + i;
    const lines = Array.from({ length: 121 }, (_, n) => ({
      type: 'add' as const,
      text: path + ' line ' + n,
    }));
    return {
      name: path,
      path,
      folder: '',
      created: true,
      changes: [
        {
          id: path,
          messageId: 'm',
          path,
          title: 'Edit ' + path,
          created: true,
          retried: false,
          state: 'applied',
          places: 1,
          parsed: { lines, hasLineNumbers: false, additions: 121, deletions: 0 },
        },
      ],
    };
  });
  render(
    <Review
      work={{ files, edited: 16, commands: [], asked: false, helpers: false }}
      sheet={false}
      path="file6"
    />,
  );
  expect(screen.queryByText('Edit file7')).toBeNull();
  expect(screen.queryByText('file6 line 120')).toBeNull();
  await userEvent.click(screen.getByText('com_ui_work_all_lines'));
  expect(screen.getByText('file6 line 120')).toBeInTheDocument();
  await userEvent.keyboard('j');
  expect(screen.getByText('Edit file7')).toBeInTheDocument();
});

it('appends a fix without replacing selected text and rejects a stale request after navigation', () => {
  const store = createStore();
  function Field({ id }: { id: string | null }) {
    const { register, setValue } = useForm<ChatFormValues>();
    useWorkWriter(id, setValue);
    return <textarea {...register('text')} id={composerTextareaId(0)} />;
  }
  const field = (id: string | null) => (
    <Provider store={store}>
      <Field id={id} />
    </Provider>
  );
  const view = render(field('one'));
  const input = screen.getByRole<HTMLTextAreaElement>('textbox');
  fireEvent.change(input, { target: { value: 'Keep my draft' } });
  input.select();
  const writer = store.get(writerAtom);
  act(() => {
    writer?.add('exit code 1', true);
    writer?.add('exit code 1', true);
  });
  expect(input.value).toBe('Keep my draft\ncom_ui_work_fix_text');
  expect(store.get(pendingQuotesByConvoId('one'))).toEqual(['exit code 1']);
  view.rerender(field('two'));
  expect(writer?.add('old error', true)).toBe(false);
  expect(store.get(pendingQuotesByConvoId('two'))).toEqual([]);
  view.rerender(field(null));
  expect(store.get(writerAtom)).toBeNull();
});

it('keeps the Commands tab open when a streaming retry updates the opened file', async () => {
  const makeWork = (changeId: string): Work => ({
    files: [
      {
        name: 'app.ts',
        path: 'src/app.ts',
        folder: 'src',
        created: false,
        changes: [
          {
            id: changeId,
            messageId: 'm1',
            path: 'src/app.ts',
            title: 'Edit app.ts',
            created: false,
            retried: false,
            state: 'applied',
            places: 1,
            parsed: {
              lines: [{ type: 'add', text: 'const x = 1;' }],
              hasLineNumbers: false,
              additions: 1,
              deletions: 0,
            },
          },
        ],
      },
    ],
    edited: 1,
    commands: [
      {
        id: 'cmd-1',
        messageId: 'm1',
        title: 'Run tests',
        command: 'npm test',
        failed: false,
        recovered: false,
        call: { args: '{"command":"npm test"}', output: 'PASS' },
      },
    ],
    asked: false,
    helpers: false,
  });

  const store = createStore();
  const panel = (changeId: string) => (
    <Provider store={store}>
      <Review work={makeWork(changeId)} sheet={false} path="src/app.ts" />
    </Provider>
  );
  const view = render(panel('c1'));
  await userEvent.click(screen.getByRole('radio', { name: 'com_ui_work_commands' }));
  expect(screen.getByRole('radio', { name: 'com_ui_work_commands' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  view.rerender(panel('c2'));
  expect(screen.getByRole('radio', { name: 'com_ui_work_commands' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
  act(() => store.set(reviewAtom, { id: 'c', path: 'src/app.ts' }));
  expect(screen.getByRole('radio', { name: 'com_ui_work_changes' })).toHaveAttribute(
    'aria-checked',
    'true',
  );
});

it('shows how a command in the background ended', async () => {
  const store = createStore();
  const output = JSON.stringify({
    background_task_id: 'task',
    tool: 'bash_tool',
    status: 'running',
    message: 'Use check_background_task to read the result.',
  });
  const work: Work = {
    files: [],
    edited: 0,
    commands: [
      {
        id: 'cmd-1',
        messageId: 'm1',
        title: 'Run tests',
        command: 'npm test',
        failed: false,
        call: { args: '{"command":"npm test"}', output, backgrounded: true },
      },
    ],
    asked: false,
    helpers: false,
  };
  render(
    <Provider store={store}>
      <Review work={work} sheet={false} />
    </Provider>,
  );
  await userEvent.click(screen.getByRole('radio', { name: 'com_ui_work_commands' }));
  expect(screen.queryByText(/failed/i)).toBeNull();
  const ended = { type: 'background_task_status', status: 'error', toolCallId: 'cmd-1' };
  act(() => store.set(messageAttachmentsMapAtom, { m1: [ended as unknown as TAttachment] }));
  expect(screen.getAllByText(/failed/i).length).toBeGreaterThan(0);
});

it('shows timed-out commands as failed in the Commands tab and re-anchors phone actions after switching branches', async () => {
  const store = createStore();
  store.set(writerAtom, { id: 'c1', add: () => true });
  const branchOne: Work = {
    files: [
      {
        name: 'one.ts',
        path: 'src/one.ts',
        folder: 'src',
        created: false,
        changes: [
          {
            id: 'e1',
            messageId: 'm-branch-1',
            path: 'src/one.ts',
            title: 'Edit one.ts',
            created: false,
            retried: false,
            state: 'applied',
            places: 1,
            parsed: {
              lines: [{ type: 'add', text: 'export const one = 1;' }],
              hasLineNumbers: false,
              additions: 1,
              deletions: 0,
            },
          },
        ],
      },
    ],
    edited: 1,
    commands: [
      {
        id: 'cmd-timeout',
        messageId: 'm-branch-1',
        title: 'Run slow check',
        command: 'sleep 10',
        failed: true,
        recovered: false,
        call: {
          args: '{"command":"sleep 10","description":"Run slow check"}',
          output: 'Timed out after 10s',
          runStepStatus: 'completed',
        },
      },
    ],
    asked: false,
    helpers: false,
  };
  const branchTwo: Work = {
    files: [
      {
        name: 'two.ts',
        path: 'src/two.ts',
        folder: 'src',
        created: false,
        changes: [
          {
            id: 'e2',
            messageId: 'm-branch-2',
            path: 'src/two.ts',
            title: 'Edit two.ts',
            created: false,
            retried: false,
            state: 'applied',
            places: 1,
            parsed: {
              lines: [{ type: 'add', text: 'export const two = 2;' }],
              hasLineNumbers: false,
              additions: 1,
              deletions: 0,
            },
          },
        ],
      },
    ],
    edited: 1,
    commands: [],
    asked: false,
    helpers: false,
  };

  const view = render(
    <Provider store={store}>
      <Review work={branchOne} sheet={true} conversationId="c1" />
    </Provider>,
  );
  const askButton = screen.getByRole('button', { name: 'com_ui_work_ask' });
  expect(askButton).toBeEnabled();

  await userEvent.click(screen.getByRole('radio', { name: 'com_ui_work_commands' }));
  expect(screen.getByRole('button', { name: /Failed/i })).toBeInTheDocument();

  await userEvent.click(screen.getByRole('radio', { name: 'com_ui_work_changes' }));
  await userEvent.click(screen.getByText('Edit one.ts'));
  view.rerender(
    <Provider store={store}>
      <Review work={branchTwo} sheet={true} conversationId="c1" />
    </Provider>,
  );
  expect(screen.getByText('Edit two.ts')).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'com_ui_work_ask' })).toBeEnabled();
});

it('loads the whole edit of a reopened chat before it counts or quotes its lines', async () => {
  const text = (count: number) => Array.from({ length: count }, (_, n) => 'line ' + n).join('\n');
  const call = (new_text: string) => ({
    id: 'edit-1',
    name: 'edit_file',
    args: JSON.stringify({ path: 'src/app.ts', intent: 'Edit app.ts', old_text: '', new_text }),
    output: 'Edited src/app.ts',
    runStepStatus: 'completed',
  });
  const reply = {
    messageId: 'm1',
    conversationId: 'c1',
    content: [
      { type: ContentTypes.TEXT, text: 'Done' },
      {
        type: ContentTypes.TOOL_CALL,
        tool_call: { ...call(text(2) + '…'), argsTruncated: true, argsLength: 900 },
      },
    ],
  } as unknown as TMessage;
  const load = jest.mocked(dataService.getToolCallPart).mockResolvedValue({
    tool_call: call(text(9)),
  } as unknown as Awaited<ReturnType<typeof dataService.getToolCallPart>>);
  const store = createStore();
  const add = jest.fn((_text: string) => true);
  store.set(writerAtom, { id: 'c1', add });
  const work = readWork([reply]);
  expect(work.files[0].additions).toBeUndefined();
  installSentinelObserver();
  render(
    <Provider store={store}>
      <Review work={work} sheet={false} conversationId="c1" />
    </Provider>,
  );
  expect(load).not.toHaveBeenCalled();
  await reachListEnd();
  expect(await screen.findByText('line 8')).toBeInTheDocument();
  expect(load).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[0][0]).toMatchObject({
    conversationId: 'c1',
    messageId: 'm1',
    toolCallId: 'edit-1',
  });
  await waitFor(() => expect(screen.getByText('+9 −0')).toBeInTheDocument());
  fireEvent.click(screen.getByRole('button', { name: 'com_ui_work_ask' }));
  expect(add.mock.calls[0][0]).toContain('line 8');
});
