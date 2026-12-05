import { render, screen } from '@testing-library/react';
import PanelTransition from './PanelTransition';

const view = (id: string, props: Partial<Parameters<typeof PanelTransition>[0]> = {}) => (
  <PanelTransition id={id} {...props}>
    <span>{id}</span>
  </PanelTransition>
);

const wrapper = (text: string) => screen.getByText(text).parentElement as HTMLElement;

describe('PanelTransition', () => {
  it('plays the enter, and replays it for the panel that takes over', () => {
    const { rerender } = render(view('one'));
    expect(wrapper('one').className).toContain('animate-in');
    const first = wrapper('one');

    rerender(view('two'));
    expect(wrapper('two')).not.toBe(first);
    expect(wrapper('two').className).toContain('animate-in');
  });

  it('lets a nested switch skip the first view and animate only on a change', () => {
    const { rerender } = render(view('one', { skipInitial: true }));
    expect(wrapper('one').className).not.toContain('animate-in');

    rerender(view('two', { skipInitial: true }));
    expect(wrapper('two').className).toContain('animate-in');
  });

  it('drops the motion for reduced motion and makes an exiting panel inert', () => {
    const { rerender } = render(view('one'));
    expect(wrapper('one').className).toContain('motion-reduce:animate-none');

    rerender(view('one', { exiting: true, from: 'end' }));
    expect(wrapper('one').className).toContain('animate-out');
    expect(wrapper('one').className).toContain('slide-out-to-right-2');
    expect(wrapper('one')).toHaveAttribute('inert');
  });
});
