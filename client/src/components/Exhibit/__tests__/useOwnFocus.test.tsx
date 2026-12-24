import { fireEvent, render, screen } from '@testing-library/react';
import { OGDialog, OGDialogContent, OGDialogTitle } from '@librechat/client';
import useOwnFocus from '../useOwnFocus';

function Question({ name, onClose }: { name: string; onClose: () => void }) {
  const place = useOwnFocus<HTMLSpanElement>(true);
  return (
    <OGDialog open onOpenChange={onClose}>
      <OGDialogContent
        aria-describedby={undefined}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          place.current?.focus();
        }}
      >
        <OGDialogTitle>
          <span ref={place} tabIndex={-1}>
            {name}
          </span>
        </OGDialogTitle>
      </OGDialogContent>
    </OGDialog>
  );
}

const press = (name: string) => fireEvent.keyDown(screen.getByText(name), { key: 'Escape' });
const release = (name: string, key = 'Escape') => fireEvent.keyUp(screen.getByText(name), { key });

let now: number;
beforeEach(() => {
  now = 1_000;
  jest.spyOn(performance, 'now').mockImplementation(() => now);
});
afterEach(() => jest.restoreAllMocks());

it('takes an Escape whose press went to the artifact', () => {
  const onClose = jest.fn();
  render(<Question name="First" onClose={onClose} />);
  now += 600;
  release('First', 'Enter');
  expect(onClose).not.toHaveBeenCalled();
  release('First');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('takes a whole Escape once', () => {
  const onClose = jest.fn();
  render(<Question name="First" onClose={onClose} />);
  now += 600;
  press('First');
  release('First');
  expect(onClose).toHaveBeenCalledTimes(1);
});

it('leaves out the release of a key that was down before the question came', () => {
  const onClose = jest.fn();
  render(<Question name="First" onClose={onClose} />);
  now += 200;
  release('First');
  expect(onClose).not.toHaveBeenCalled();
});

it('closes only the question in front', () => {
  const onFirst = jest.fn();
  const onSecond = jest.fn();
  render(<Question name="First" onClose={onFirst} />);
  render(<Question name="Second" onClose={onSecond} />);
  now += 600;
  release('Second');
  expect(onSecond).toHaveBeenCalledTimes(1);
  expect(onFirst).not.toHaveBeenCalled();
});
