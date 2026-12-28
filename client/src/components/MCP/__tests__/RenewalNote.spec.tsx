import { render, screen } from '@testing-library/react';
import RenewalNote from '../RenewalNote';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, number>) =>
    values ? `${key}:${values[0]}` : key,
}));

const note = (hours: number, renewsFromHours?: number) =>
  render(
    <RenewalNote
      id="note"
      hours={hours}
      offer={{ digest: 'digest', maxLifetimeHours: 720, renewsFromHours }}
    />,
  );

it('says that a grant made for long enough renews at each sign-in', () => {
  note(168, 168);
  expect(screen.getByText('com_ui_schedule_consent_renews')).toBeInTheDocument();
});

it('says that a shorter one ends, and from how many hours it would not', () => {
  note(167, 168);
  expect(screen.getByText('com_ui_schedule_consent_ends:168')).toBeInTheDocument();
});

it('promises nothing where the deployment renews none', () => {
  const { container } = note(168);
  expect(container).toBeEmptyDOMElement();
});
