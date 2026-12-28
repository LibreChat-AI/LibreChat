import { createStore, Provider } from 'jotai';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { draftArgsAtom } from '../state';
import Draft from '../Draft';

/** Draws with the real library, which needs a layout that there is none of here. */
const mockMermaid = jest.fn((_options: { content: string }): { svg?: string } => ({}));
jest.mock('~/hooks/Mermaid', () => ({
  useMermaid: (options: { content: string }) => mockMermaid(options),
}));

type Store = ReturnType<typeof createStore>;
let store: Store;
const onClose = jest.fn();

const write = (kind: string, content: string, path = 'file') => {
  const args = JSON.stringify({ title: 'Garden', kind, files: [{ path, content }] });
  act(() => store.set(draftArgsAtom, args.slice(0, -4)));
};
const pass = (ms: number) =>
  act(() => {
    jest.advanceTimersByTime(ms);
  });
const draw = () =>
  render(
    <Provider store={store}>
      <Draft onClose={onClose} />
    </Provider>,
  );
const frames = () => Array.from(document.querySelectorAll('iframe'));

beforeEach(() => {
  jest.useFakeTimers();
  jest.clearAllMocks();
  store = createStore();
});
afterEach(() => jest.useRealTimers());

it('draws a page in a frame that can do nothing', () => {
  write('html', '<h1>One', 'index.html');
  draw();
  expect(screen.getByText('Preview, scripts are off')).toBeInTheDocument();
  expect(frames()).toHaveLength(2);
  for (const frame of frames()) {
    expect(frame).toHaveAttribute('sandbox', '');
    expect(frame).toHaveAttribute('inert');
    expect(frame.closest('[aria-hidden="true"]')).not.toBeNull();
  }
});

it('draws at most twice a second, and shows a state once it is loaded', () => {
  write('html', '<h1>One', 'index.html');
  draw();
  const [first, second] = frames();
  write('html', '<h1>One</h1><p>Two', 'index.html');
  write('html', '<h1>One</h1><p>Two</p><p>Three', 'index.html');
  pass(499);
  expect(second.srcdoc).toBe('');
  pass(1);
  expect(first.srcdoc).not.toContain('Three');
  expect(second.srcdoc).toContain('Three');
  expect(first).toHaveClass('z-10');
  fireEvent.load(second);
  expect(first).not.toHaveClass('z-10');
  expect(second).toHaveClass('z-10');
});

it('draws a document as a message, and follows text that keeps coming', () => {
  write('document', '# Plan');
  draw();
  expect(screen.getByText('Preview')).toBeInTheDocument();
  expect(screen.getByRole('heading', { level: 1, name: 'Plan' })).toBeInTheDocument();
  for (let step = 1; step <= 10; step++) {
    write('document', `# Plan\n\nstep ${step}`);
    pass(100);
  }
  expect(screen.getByText('step 10')).toBeInTheDocument();
  expect(frames()).toHaveLength(0);
});

it('keeps the diagram that could be drawn last', () => {
  mockMermaid.mockReturnValueOnce({ svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' });
  write('diagram', 'flowchart TD\n  a --> b\n  b --');
  draw();
  expect(mockMermaid).toHaveBeenCalledWith(
    expect.objectContaining({ content: 'flowchart TD\n  a --> b\n' }),
  );
  expect(screen.getByRole('img', { name: 'Garden' })).toBeInTheDocument();
  write('diagram', 'flowchart TD\n  a --> b\n  b -->\n');
  pass(500);
  expect(screen.getByRole('img', { name: 'Garden' })).toBeInTheDocument();
});

it('draws an SVG file without scripts as well', () => {
  write('diagram', '<svg viewBox="0 0 9 9"><script>run()</script><text>drawn', 'a.svg');
  draw();
  expect(frames()[0].srcdoc).toContain('drawn');
  expect(frames()[0].srcdoc).not.toContain('run()');
});

it('shows the code of a React artifact, and follows the file that is being written', () => {
  const files = [
    { path: 'data.ts', content: 'export const rows = [];' },
    { path: 'App.tsx', content: 'export default () => <p>Hi' },
  ];
  const writeFiles = (count: number) => {
    const args = { title: 'Garden', kind: 'react', files: files.slice(0, count) };
    act(() => store.set(draftArgsAtom, JSON.stringify(args).slice(0, -4)));
  };
  writeFiles(1);
  draw();
  expect(screen.getByText('data.ts. The artifact is shown once it is saved.')).toBeInTheDocument();
  expect(screen.getByLabelText('Content of data.ts')).toHaveTextContent('export const rows = []');
  writeFiles(2);
  pass(500);
  expect(screen.getByLabelText('Content of App.tsx')).toHaveTextContent('() => <p>Hi');
  expect(frames()).toHaveLength(0);
});

it('says that it waits, and can be closed', () => {
  write('html', '<html><head><style>p {', 'index.html');
  draw();
  expect(screen.getByRole('status')).toHaveTextContent('Waiting for something to show');
  fireEvent.click(screen.getByRole('button', { name: 'Close artifact' }));
  expect(onClose).toHaveBeenCalledTimes(1);
});
