/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import { ContentTypes, lockArtifactResult, includeArtifactResult } from 'librechat-data-provider';
import type { StoredContentPart } from 'librechat-data-provider';
import type { ExhibitPanel, MessagePartsHost } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { getToolMeta } from '../../../core/parts/outcome';
import { initEnglish } from '../../../__fixtures__/i18n';
import { ContentParts } from '../../ContentParts';

beforeAll(initEnglish);

const artifact = { artifactId: 'artifact_a', version: 1, kind: 'html', title: 'Report' } as const;
const panel = {
  open: jest.fn(),
  close: jest.fn(),
  offer: jest.fn(),
  follow: jest.fn(),
  settle: jest.fn(),
};

const saved = (version = 1, artifactId: string = artifact.artifactId, title = 'Report') =>
  JSON.stringify({ artifact_id: artifactId, version, kind: 'html', title });

type Call = {
  id?: string;
  name?: string;
  args?: object | string;
  output?: string;
  live?: boolean;
  status?: 'completed' | 'cancelled';
};

const call = ({
  id = 'call',
  name = 'create_artifact',
  args = { title: 'Report', kind: 'html', files: [{ path: 'index.html', content: '<p>Hi</p>' }] },
  output = '',
  live = false,
  status = 'completed',
}: Call): StoredContentPart => ({
  type: ContentTypes.TOOL_CALL,
  tool_call: {
    id,
    name,
    args: typeof args === 'string' ? args : JSON.stringify(args),
    output,
    type: 'tool_call',
    progress: live ? 0.1 : 1,
    ...(!live && { runStepStatus: status }),
  },
});

const withPanel = (
  current: ExhibitPanel['current'] = null,
  early?: ExhibitPanel['saved'],
): Partial<MessagePartsHost> => {
  const value: ExhibitPanel = { ...panel, current, saved: early };
  return { useExhibitPanel: () => value };
};

function tree(parts: StoredContentPart[], host: Partial<MessagePartsHost>, isSubmitting: boolean) {
  return (
    <MessagePartsHostProvider host={createMessagePartsHost(host)}>
      <ContentParts
        messageId="reply"
        content={parts}
        isCreatedByUser={false}
        showThinking={false}
        isSubmitting={isSubmitting}
        isLast
        isLatestMessage
      />
    </MessagePartsHostProvider>
  );
}

const draw = (parts: StoredContentPart[], host = withPanel(), isSubmitting = false) =>
  render(tree(parts, host, isSubmitting));

const links = () => screen.queryAllByRole('button', { name: /Click to (open|close)/ });

beforeEach(() => jest.clearAllMocks());

it('has the focus once it is clicked, also where the browser leaves that on the area around it', () => {
  const { container } = draw([call({ output: saved() })]);
  const [link] = links();
  container.tabIndex = -1;
  container.focus();
  fireEvent.click(link);
  expect(link).toHaveFocus();
});

it('opens what a call published, and closes it again', () => {
  const { unmount } = draw([call({ output: saved() })]);
  expect(screen.getByRole('button', { name: /Created Report/ })).toBeInTheDocument();
  const [link] = links();
  expect(link).toHaveTextContent(/Report.*HTML.*Version 1/);
  expect(link).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(link);
  expect(panel.open).toHaveBeenCalledWith(artifact);
  expect(panel.offer).not.toHaveBeenCalled();
  unmount();

  draw([call({ output: saved() })], withPanel(artifact));
  expect(links()[0]).toHaveAttribute('aria-expanded', 'true');
  fireEvent.click(links()[0]);
  expect(panel.close).toHaveBeenCalledTimes(1);
});

it.each([
  ['alone', []],
  ['in a fold', [call({ id: 'list', name: 'list_artifacts', output: '{"artifacts":[]}' })]],
])('can open what a call has read, %s, and does not open it by itself', (_case, before) => {
  const output = saved(2).replace(',"kind"', ',"live_version":2$&');
  const read = call({ name: 'read_artifact', args: { artifact_id: 'artifact_a' }, output });
  draw([...before, read], withPanel(), true);
  expect(panel.offer).not.toHaveBeenCalled();
  expect(links()).toHaveLength(1);
  fireEvent.click(links()[0]);
  expect(panel.open).toHaveBeenCalledWith({ ...artifact, version: 2 });
});

describe('the guide a model reads before it writes', () => {
  const guide = (output: string, status?: 'cancelled') =>
    call({ id: 'guide', name: 'artifact_guide', args: {}, output, status });

  it('has no row when it worked, so the artifact has the only one', () => {
    draw([guide('# How to write artifacts'), call({ output: saved() })]);
    expect(screen.queryByText(/Artifact guide/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Ran 2 actions/)).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Created Report/ })).toBeInTheDocument();
    expect(links()).toHaveLength(1);
  });

  it('leaves the reply waiting, not blank, while the guide is all it has', () => {
    const { container } = draw([guide('# How to write artifacts')], withPanel(), true);
    expect(screen.queryByText(/Artifact guide/)).not.toBeInTheDocument();
    expect(container.querySelector('.result-thinking')).toBeInTheDocument();
  });

  it('keeps its row when it failed', () => {
    draw([guide('Error processing tool artifact_guide: unavailable'), call({ output: saved() })]);
    expect(screen.getByText(/Ran 2 actions/)).toBeInTheDocument();
    expect(screen.getByText(/Artifact guide/)).toBeInTheDocument();
  });
});

it('keeps one row per artifact in view when the calls are folded', () => {
  draw([
    call({ id: 'one', output: saved(1) }),
    call({ id: 'two', name: 'update_artifact', output: saved(2) }),
    call({ id: 'three', output: saved(1, 'artifact_b', 'Notes') }),
    { type: ContentTypes.TEXT, text: 'Done' },
  ]);
  expect(links().map(({ textContent }) => textContent)).toEqual([
    expect.stringMatching(/Report.*Version 2/),
    expect.stringMatching(/Notes.*Version 1/),
  ]);
});

it('opens the version that its row names, also when another one is shown', () => {
  const later = { ...artifact, version: 2 };
  draw([call({ output: saved(1) })], withPanel(later));
  expect(links()[0]).toHaveAttribute('aria-expanded', 'false');
  fireEvent.click(links()[0]);
  expect(panel.open).toHaveBeenCalledWith(artifact);
  expect(panel.close).not.toHaveBeenCalled();
});

it.each([
  ['a removed file', { remove: ['style.css'] }, 'Removed style.css'],
  ['a change of the title alone', { title: 'Report' }, /"title":"Report"/],
])('shows %s', (_case, change, text) => {
  const args = { artifact_id: 'artifact_a', base_version: 1, ...change };
  draw([call({ name: 'update_artifact', args, output: saved(2) })]);
  fireEvent.click(screen.getByRole('button', { name: /Updated Report/ }));
  expect(screen.getByText(text)).toBeInTheDocument();
});

it('offers an artifact once, while its reply is being written', () => {
  const parts = [call({ output: saved() })];
  const host = withPanel();
  const { rerender } = draw([call({ live: true })], host, true);
  expect(panel.offer).not.toHaveBeenCalled();
  rerender(tree(parts, host, true));
  rerender(tree([...parts], host, true));
  expect(panel.offer).toHaveBeenCalledTimes(1);
  expect(panel.offer).toHaveBeenCalledWith(artifact);
});

describe('a call that is writing', () => {
  const args = '{"title":"Report","kind":"html","files":[{"path":"index.html","content":"<h1>';
  const other = call({ id: 'other', name: 'bash_tool', args: {}, output: 'ok' });

  it.each([
    ['on its own', []],
    ['among other calls', [other]],
  ])('is followed until it is over %s, and only then offered', (_case, before) => {
    const host = withPanel();
    const { rerender, unmount } = draw([...before, call({ args, live: true })], host, true);
    expect(panel.follow).toHaveBeenLastCalledWith({ callId: 'call', args, kind: 'html' });
    rerender(tree([...before, call({ args: `${args}Gar`, live: true })], host, true));
    expect(panel.follow).toHaveBeenLastCalledWith(expect.objectContaining({ args: `${args}Gar` }));
    expect(panel.settle).not.toHaveBeenCalled();

    rerender(tree([...before, call({ output: saved() })], host, true));
    expect(panel.settle.mock.calls).toEqual([['call']]);
    expect(panel.offer.mock.calls).toEqual([[artifact]]);
    expect(panel.settle.mock.invocationCallOrder[0]).toBeLessThan(
      panel.offer.mock.invocationCallOrder[0],
    );
    unmount();
    expect(panel.settle).toHaveBeenCalledTimes(1);
  });

  it('is over when the reply is stopped', () => {
    const host = withPanel();
    const { rerender } = draw([call({ args, live: true })], host, true);
    rerender(tree([call({ args, live: true })], host, false));
    expect(panel.settle.mock.calls).toEqual([['call']]);
    expect(panel.offer).not.toHaveBeenCalled();
  });

  it('is not followed in a reply from before, or by a host that does not preview', () => {
    draw([call({ args, live: true })]);
    expect(panel.follow).not.toHaveBeenCalled();
    const { follow: _follow, settle: _settle, ...older } = { ...panel, current: null };
    draw([call({ args, live: true })], { useExhibitPanel: () => older }, true);
    expect(screen.getAllByRole('button', { name: /Creating Report/ })).not.toHaveLength(0);
  });
});

it('can be opened as soon as it is saved, while the call waits to learn how it displays', () => {
  const host = withPanel(null, { call: artifact });
  const { rerender } = draw([call({ live: true })], host, true);
  expect(screen.getByText('Checking the result')).toBeInTheDocument();
  fireEvent.click(links()[0]);
  expect(panel.open).toHaveBeenCalledWith(artifact);

  rerender(tree([call({ output: saved() })], host, true));
  expect(links()).toHaveLength(1);
  expect(screen.queryByText('Checking the result')).not.toBeInTheDocument();
});

it('does not ask for the panel where no call can have published anything', () => {
  const useExhibitPanel = jest.fn(() => null);
  draw([call({ name: 'web_search' }), call({ id: 'b', name: 'web_search' })], { useExhibitPanel });
  expect(useExhibitPanel).not.toHaveBeenCalled();
});

it('can still be opened when the reply was stopped after it was saved', () => {
  draw([call({ status: 'cancelled' })], withPanel(null, { call: artifact }));
  expect(links()).toHaveLength(1);
  expect(screen.queryByText('Checking the result')).not.toBeInTheDocument();
});

it('says what its page may read, also when it cannot be opened here', () => {
  const live = [
    ['warehouse', 'run_report'],
    ['crm', 'find'],
  ];
  const output = JSON.stringify({ ...JSON.parse(saved()), live, entry: 'index.html' });
  const text = 'Gets live data with: run_report (warehouse), find (crm)';
  const isText = (_content: string, element: Element | null) =>
    element?.tagName === 'P' && element.textContent === text;
  const { unmount } = draw([call({ output })]);
  expect(screen.getByText(isText)).toBeInTheDocument();
  unmount();
  draw([call({ output })], createMessagePartsHost());
  expect(screen.getByText(isText)).toBeInTheDocument();
});

it('says how many problems were found when it was displayed', () => {
  const output = JSON.stringify({ ...JSON.parse(saved()), problems: 2, entry: 'index.html' });
  draw([call({ output })]);
  expect(links()[0]).toHaveTextContent('2 problems');
});

it('names the artifact and shows its text while it arrives', () => {
  const args = '{"title":"Report","files":[{"path":"index.html","content":"<h1>Gar';
  draw([call({ args, live: true })], withPanel(), true);
  const row = screen.getByRole('button', { name: /Creating Report/ });
  fireEvent.click(row);
  expect(screen.getByText('index.html')).toBeInTheDocument();
  expect(screen.getByText('<h1>Gar')).toBeInTheDocument();
  expect(links()).toEqual([]);
});

it('says so when it is not known whether the change was saved', () => {
  const output = JSON.stringify({ error: { code: 'unavailable', message: 'Read it first.' } });
  draw([call({ name: 'update_artifact', output })]);
  expect(screen.getByText(/may have been saved/)).toBeInTheDocument();
  expect(screen.queryByText(/not saved/)).not.toBeInTheDocument();
});

it.each([
  ['version_conflict', 'not saved, someone else changed it'],
  ['edits_failed', 'not saved, some edits did not match'],
  ['a_code_of_a_newer_server', 'not saved'],
])('says why nothing was saved: %s', (code, reason) => {
  const output = JSON.stringify({ saved: false, live_version: 2, error: { code } });
  draw([call({ name: 'update_artifact', output })]);
  expect(screen.getByText(`· ${reason}`)).toBeInTheDocument();
  expect(links()).toEqual([]);
});

describe('an artifact that was not shared with the chat', () => {
  const locked = (name: string, output: string, id = name) =>
    call({ id, name, args: '{}', output: lockArtifactResult(output) });
  const notes = () => screen.queryAllByText('Not shared with this chat.');

  /** The panel is there in a copy of the chat, and there is nothing that it could open. */
  it.each([
    ['on a share link', { useExhibitPanel: () => null }],
    ['in a copy of the chat', withPanel()],
  ])('is named and cannot be opened %s', (_case, host) => {
    draw([locked('create_artifact', saved(2))], host, true);
    expect(screen.getByText('Created Report')).toBeInTheDocument();
    expect(screen.getByText('Version 2')).toBeInTheDocument();
    expect(notes()).toHaveLength(1);
    expect(links()).toEqual([]);
    expect(panel.offer).not.toHaveBeenCalled();
  });

  it('has one row, at its newest version, when the calls are folded', () => {
    draw([
      locked('create_artifact', saved(1)),
      locked('update_artifact', saved(2)),
      locked('read_artifact', saved(1)),
      locked('read_artifact', saved(1, 'artifact_b', 'Notes'), 'other'),
    ]);
    expect(notes()).toHaveLength(2);
    expect(screen.getByText('Version 2')).toBeInTheDocument();
  });

  it.each([
    ['list_artifacts', 'List artifacts'],
    ['inspect_artifact', 'Check artifact'],
    ['update_artifact', 'Update artifact'],
  ])('leaves the name of the tool when nothing else is known: %s', (name, label) => {
    draw([locked(name, '{"artifacts":[]}')]);
    expect(screen.getByText(label)).toBeInTheDocument();
    expect(notes()).toEqual([]);
    expect(document.body).not.toHaveTextContent(/shared/);
  });

  it.each([
    ['{"saved":false,"error":{"code":"edits_failed"}}', 'not saved'],
    ['{"error":{"code":"unavailable"}}', 'failed, but the change may have been saved'],
  ])('still says that a change failed: %s', (output, verdict) => {
    const failed = locked('update_artifact', output);
    draw([failed]);
    expect(screen.getByText(new RegExp(verdict))).toBeInTheDocument();
    expect(getToolMeta(failed)).toMatchObject({ failed: true });
  });
});

describe('an artifact that was shared with the chat', () => {
  const included = (name: string, version: number, id = name) =>
    call({
      id,
      name,
      args: '{}',
      output: includeArtifactResult({ ...artifact, version }),
    });

  it.each([
    ['create_artifact', 'Created Report'],
    ['update_artifact', 'Updated Report'],
  ])('opens at its version, and has nothing to unfold: %s', (name, line) => {
    draw([included(name, 2)]);
    expect(screen.getByText(line)).toBeInTheDocument();
    /** A row without anything to unfold is a button that does nothing. */
    const buttons = screen.getAllByRole('button').filter((one) => !one.hasAttribute('disabled'));
    expect(buttons).toEqual(links());
    fireEvent.click(links()[0]);
    expect(panel.open).toHaveBeenCalledWith({ ...artifact, version: 2 });
    expect(panel.offer).not.toHaveBeenCalled();
  });

  it('has one row, at its newest version, when the calls are folded', () => {
    draw([included('create_artifact', 1), included('update_artifact', 2)]);
    expect(links()).toHaveLength(1);
    expect(screen.getByText('Version 2')).toBeInTheDocument();
    expect(screen.queryByText('Not shared with this chat.')).not.toBeInTheDocument();
  });
});

it.each([
  ['a host without a panel', {}],
  ['a place where nothing can be opened', { useExhibitPanel: () => null }],
])('names the artifact without a button in %s', (_case, host) => {
  draw([call({ output: saved() })], host, true);
  expect(screen.getByText('Version 1')).toBeInTheDocument();
  expect(screen.getByText('Open this in the original chat.')).toBeInTheDocument();
  expect(links()).toEqual([]);
});
