/**
 * @jest-environment jsdom
 */
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ElementType } from 'react';
import type { MessagePartsVisualProps } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { VISUAL_LIMITS } from '../../../core/visual';
import { LATE } from '../../../react/messages/late';
import MarkdownLite from '../../markdown/Lite';
import Markdown from '../../markdown/Markdown';

let width = 700;

beforeAll(initEnglish);
beforeAll(() => {
  window.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.IntersectionObserver = class {
    observe() {}
    disconnect() {}
  } as unknown as typeof IntersectionObserver;
  Object.defineProperty(HTMLElement.prototype, 'clientWidth', {
    configurable: true,
    get: () => width,
  });
});
beforeEach(() => {
  jest.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  width = 700;
});

const show = (value: unknown, isSubmitting = false) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  const host = createMessagePartsHost({
    useMessage: () => ({ messageId: 'reply', isSubmitting, isLatestMessage: true }),
  });
  return render(
    <MessagePartsHostProvider host={host}>
      <MarkdownLite content={`\`\`\`visual\n${text}\n\`\`\`\n`} />
    </MessagePartsHostProvider>,
  );
};
const stateOf = () => document.querySelector('[data-visual]')?.getAttribute('data-visual');

const chart = {
  kind: 'line',
  title: 'Sign-ups',
  summary: 'They rise.',
  x: ['Jan', 'Feb', 'Mar'],
  series: [{ name: 'Sign-ups', values: [100, 200, 300], projectedFrom: 2 }],
};
const compare = {
  kind: 'compare',
  title: 'Hosting',
  options: [{ name: 'Shared' }, { name: 'Managed', recommended: true }],
  rows: [
    { label: 'Price', values: ['$12', '$49'] },
    { label: 'Backups', values: [false, true] },
  ],
};
const flow = {
  kind: 'flow',
  title: 'Refund',
  nodes: [
    { id: 'a', label: 'Asked', type: 'start' },
    { id: 'b', label: 'In time?', type: 'decision' },
    { id: 'c', label: 'Paid', type: 'end' },
  ],
  edges: [
    { from: 'a', to: 'b' },
    { from: 'b', to: 'c', label: 'yes' },
    { from: 'b', to: 'a', label: 'no' },
    { from: 'b', to: 'b' },
  ],
};
const timeline = {
  kind: 'timeline',
  title: 'Launch',
  events: [
    { when: 'May', title: 'Beta', state: 'now' },
    { when: 'June', title: 'Launch', state: 'next' },
  ],
};
const calculator = {
  kind: 'calculator',
  title: 'Savings',
  inputs: [{ id: 'monthly', label: 'Monthly', min: 0, max: 1000, step: 10, value: 300, unit: '$' }],
  outputs: [{ label: 'In a year', formula: 'monthly * 12', unit: '$', decimals: 0 }],
};

describe('a visual in a reply', () => {
  it('draws a chart whose values can be read with the arrow keys', async () => {
    show(chart);
    const slider = await screen.findByRole('slider', { name: 'Sign-ups' });
    expect(stateOf()).toBe('line');
    expect(slider).toHaveAttribute('aria-valuetext', 'Mar, Sign-ups 300 (estimate)');
    fireEvent.keyDown(slider, { key: 'Home' });
    expect(slider).toHaveAttribute('aria-valuetext', 'Jan, Sign-ups 100');
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider).toHaveAttribute('aria-valuetext', 'Feb, Sign-ups 200');
  });

  it('says of a hidden value that it is hidden', async () => {
    const text = JSON.stringify(chart).replace('[100,200,300]', '[100,[PHONE_1],300]');
    show(text);
    const slider = await screen.findByRole('slider');
    fireEvent.keyDown(slider, { key: 'Home' });
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(slider).toHaveAttribute('aria-valuetext', 'Feb, Sign-ups hidden');
    expect(within(slider).getByText('hidden')).toBeVisible();
    expect(screen.getByRole('rowheader', { name: 'Feb' }).closest('tr')).toHaveTextContent(
      'hidden',
    );
  });

  it('marks the points that stand alone between missing values', async () => {
    show({
      ...chart,
      x: ['a', 'b', 'c', 'd'],
      series: [{ name: 'A', values: [5, null, 7, null] }],
    });
    await screen.findByRole('slider');
    expect(document.querySelectorAll('svg circle')).toHaveLength(2);
  });

  it('writes the axis of small values with their digits', async () => {
    show({ ...chart, series: [{ name: 'A', values: [0.001, 0.002, 0.003] }] });
    await screen.findByRole('slider');
    expect(document.querySelector('svg')).toHaveTextContent('0.002');
  });

  it('gives lying bars below zero the whole width', async () => {
    width = 200;
    const x = ['The first long name', 'The second long name'];
    show({ ...chart, kind: 'bar', x, series: [{ name: 'A', values: [-0.1, -0.2] }] });
    await waitFor(() => expect(document.querySelectorAll('.bg-current')).toHaveLength(2));
    const widths = [...document.querySelectorAll<HTMLElement>('.bg-current')].map((bar) =>
      parseFloat(bar.style.width),
    );
    expect(widths).toEqual([50, 100]);
  });

  it('keeps the values of a tapped point after the finger has left', async () => {
    show(chart);
    const slider = await screen.findByRole('slider');
    const lift = (pointerType: string) =>
      fireEvent(slider, Object.assign(new Event('pointerout', { bubbles: true }), { pointerType }));
    fireEvent(slider, new MouseEvent('pointerdown', { bubbles: true, clientX: 0 }));
    lift('touch');
    expect(slider).toHaveAttribute('aria-valuetext', 'Jan, Sign-ups 100');
    lift('mouse');
    expect(slider).toHaveAttribute('aria-valuetext', 'Mar, Sign-ups 300 (estimate)');
  });

  it('has the values of a picture in a table beside it', async () => {
    show(chart);
    await screen.findByRole('slider');
    const row = screen.getByRole('rowheader', { name: 'Feb' }).closest('tr');
    expect(row).toHaveTextContent('Feb200');
    expect(screen.getByText('They rise.').parentElement).toHaveClass('sr-only');
  });

  it('draws bars, lying where their names are long', async () => {
    const bar = { ...chart, kind: 'bar', series: [{ name: 'Sum', values: [3, -1, 2] }] };
    const { unmount } = show(bar);
    await screen.findByRole('slider');
    unmount();
    show({
      ...bar,
      x: ['Answering the mail of customers', 'Writing reports for management', 'All else'],
    });
    await waitFor(() => expect(stateOf()).toBe('bar'));
    expect(screen.queryByRole('slider')).toBeNull();
  });

  it('puts options side by side, and below each other where there is no room', async () => {
    const { unmount } = show(compare);
    const table = await screen.findByRole('table', { name: 'Hosting' });
    expect(within(table).getByRole('columnheader', { name: /Managed.*Best fit/ })).toBeVisible();
    expect(within(table).getByRole('img', { name: 'Yes' })).toBeVisible();
    unmount();
    width = 320;
    show(compare);
    await waitFor(() => expect(document.querySelectorAll('dl')).toHaveLength(2));
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('draws a flow with a way back, and leaves out an arrow from a box to itself', async () => {
    show(flow);
    await waitFor(() => expect(document.querySelectorAll('svg rect')).toHaveLength(3));
    expect(document.querySelectorAll('path[marker-end]')).toHaveLength(3);
    expect(screen.getByRole('rowheader', { name: 'Asked' })).toBeInTheDocument();
  });

  it('draws a timeline and names the event it has reached', async () => {
    show(timeline);
    const list = await screen.findByRole('list', { name: 'Launch' });
    const [now, next] = within(list).getAllByRole('listitem');
    expect(now).toHaveAttribute('aria-current', 'step');
    expect(now).toHaveTextContent('May · now');
    expect(next).not.toHaveAttribute('aria-current');
  });

  it('works a calculator out again when its slider is moved with the keyboard', async () => {
    show(calculator);
    const slider = await screen.findByRole('slider', { name: 'Monthly' });
    expect(slider).toHaveAttribute('aria-valuetext', '$300');
    expect(screen.getByText('$3,600')).toBeVisible();
    act(() => slider.focus());
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(screen.getByText('$3,720')).toBeVisible();
  });
});

describe('a calculator whose input is named like something every object has', () => {
  it('starts with the value it was given', async () => {
    const inputs = [{ id: 'constructor', label: 'People', min: 0, max: 9, step: 1, value: 4 }];
    const outputs = [{ label: 'Twice', formula: 'constructor * 2' }];
    show({ kind: 'calculator', inputs, outputs });
    const slider = await screen.findByRole('slider', { name: 'People' });
    expect(slider).toHaveAttribute('aria-valuenow', '4');
    expect(screen.getByText('8', { selector: 'dd' })).toBeVisible();
    act(() => slider.focus());
    fireEvent.keyDown(slider, { key: 'ArrowRight' });
    expect(screen.getByText('10', { selector: 'dd' })).toBeVisible();
  });
});

describe('a visual that is still being written', () => {
  it('grows with its points, and holds the place of a flow', async () => {
    const start = '{"kind":"line","x":["Jan","Feb"],"series":[{"name":"A","values":[1,2';
    const { unmount } = show(`${start},`, true);
    await screen.findByRole('slider');
    unmount();
    show(JSON.stringify(flow).slice(0, -20), true);
    expect(stateOf()).toBe('writing');
    expect(screen.getByRole('status', { name: 'Drawing a visual' })).toBeVisible();
    expect(document.querySelector('svg rect')).toBeNull();
  });

  it('is shown as text when the reply ended before it did', () => {
    show(JSON.stringify(flow).slice(0, -20));
    expect(stateOf()).toBe('text');
    expect(screen.getByRole('rowheader', { name: 'Asked' })).toBeVisible();
  });
});

describe('a visual that cannot be drawn', () => {
  it.each([
    ['a newer version', { ...chart, v: 2 }],
    ['an unknown kind', { ...chart, kind: 'globe' }],
  ])('shows the words of %s', (_, value) => {
    show(value);
    expect(stateOf()).toBe('text');
    expect(screen.getByText('Sign-ups')).toBeVisible();
    expect(screen.getByText('They rise.')).toBeVisible();
  });

  it('shows every value of one that is too large', () => {
    const x = Array.from({ length: VISUAL_LIMITS.points + 1 }, (_, index) => `Day ${index}`);
    show({ ...chart, x, series: [{ name: 'A', values: x.map((_, index) => index) }] });
    expect(stateOf()).toBe('text');
    expect(screen.getAllByRole('rowheader')).toHaveLength(x.length);
  });

  it('stays code where it holds nothing to read', () => {
    show('this is not a visual');
    expect(stateOf()).toBeUndefined();
    expect(screen.getByText(/this is not a visual/)).toBeVisible();
  });

  it('leaves a longer language name to the code block', () => {
    render(
      <MessagePartsHostProvider host={createMessagePartsHost({})}>
        <MarkdownLite content={'```visual-basic\nDim x\n```\n'} />
      </MessagePartsHostProvider>,
    );
    expect(stateOf()).toBeUndefined();
    expect(screen.getByText(/Dim x/)).toBeVisible();
  });
});

describe('a visual that the model draws itself', () => {
  const page = '<svg></svg><script>run()</script>';
  const head = JSON.stringify({ v: 1, kind: 'html', title: 'Gears', summary: 'They turn.' });
  const renderVisual = jest.fn(({ describe }: MessagePartsVisualProps) => (
    <div data-testid="frame">{describe(true)}</div>
  ));
  const reply = (
    source: string,
    { isSubmitting = false, slot = true, Text = Markdown as ElementType } = {},
  ) => {
    const host = createMessagePartsHost({
      useMessage: () => ({ messageId: 'reply', isSubmitting, isLatestMessage: true }),
      ...(slot && { renderVisual }),
    });
    return render(
      <MessagePartsHostProvider host={host}>
        <Text content={`\`\`\`visual\n${source}\n\`\`\`\n`} isLatestMessage={true} />
      </MessagePartsHostProvider>,
    );
  };
  beforeEach(() => renderVisual.mockClear());

  it('is handed to the host once the reply is finished, and never becomes part of the page', () => {
    const { container } = reply(`${head}\n${page}`);
    expect(renderVisual).toHaveBeenCalledWith(
      expect.objectContaining({ html: page, title: 'Gears', size: head.length + page.length + 2 }),
    );
    expect(screen.getByTestId('frame')).toHaveTextContent('They turn.');
    expect(screen.getByRole('figure', { name: 'Gears' })).toBeInTheDocument();
    expect(container.querySelector('script')).toBeNull();
    const late = jest.fn();
    document.addEventListener(LATE, late, { once: true });
    renderVisual.mock.calls[0][0].onSize();
    expect(late).toHaveBeenCalledTimes(1);
  });

  it('waits for the end of the reply', () => {
    reply(`${head}\n${page}`, { isSubmitting: true });
    expect(renderVisual).not.toHaveBeenCalled();
    expect(stateOf()).toBe('writing');
  });

  it.each<[string, string, { slot?: boolean; Text?: ElementType }]>([
    ['the host has no place for it', `${head}\n${page}`, { slot: false }],
    ['the reply was cut off in it', `${head}\n<svg></svg><script>run(`, {}],
    ['there is no page below it', head, {}],
    ['it is far too long', `${head}\n${page}<script>run()${' '.repeat(24_000)}</script>`, {}],
    ['it is not part of a reply', `${head}\n${page}`, { Text: MarkdownLite }],
  ])('is read as a sentence where %s', (_, source, options) => {
    reply(source, options);
    expect(renderVisual).not.toHaveBeenCalled();
    expect(screen.getByText('They turn.')).toBeVisible();
    expect(screen.queryByText(/run\(/)).toBeNull();
  });
});
