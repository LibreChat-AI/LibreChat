import '@testing-library/jest-dom';
import { render, screen, within } from '@testing-library/react';
import { Stepper } from './Stepper';

const steps = ['App', 'Verify', 'Workspace', 'Agent'];

describe('Stepper', () => {
  it('tells assistive tech which steps are done, current and still to come', () => {
    const { rerender } = render(<Stepper steps={steps} current={0} label="Setup" done="Done" />);
    const states = () =>
      within(screen.getByRole('list'))
        .getAllByRole('listitem')
        .map((item) => [item.textContent, item.getAttribute('aria-current')]);

    expect(states()).toEqual([
      ['App', 'step'],
      ['Verify', null],
      ['Workspace', null],
      ['Agent', null],
    ]);

    rerender(<Stepper steps={steps} current={2} label="Setup" done="Done" />);

    expect(states()).toEqual([
      ['App, Done', null],
      ['Verify, Done', null],
      ['Workspace', 'step'],
      ['Agent', null],
    ]);
    expect(
      Number(screen.getByRole('progressbar', { name: 'Setup' }).getAttribute('aria-valuenow')),
    ).toBeCloseTo(200 / 3);
  });
});
