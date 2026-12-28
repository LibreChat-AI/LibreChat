/**
 * @jest-environment jsdom
 */
import { render, screen, fireEvent } from '@testing-library/react';
import { initEnglish } from '../../../__fixtures__/i18n';
import PluginNotes from '../PluginNotes';

beforeAll(initEnglish);

describe('PluginNotes', () => {
  it.each([undefined, null, []])('shows nothing without a note: %j', (notes) => {
    const { container } = render(<PluginNotes notes={notes} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('opens to what the model was told, and closes again', () => {
    render(<PluginNotes notes={[{ plugin: 'Calendar', text: 'It ships on Friday.' }]} />);
    const line = screen.getByRole('button', { name: 'Calendar added a note' });
    expect(line).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(line);
    expect(line).toHaveAttribute('aria-expanded', 'true');
    const panel = document.getElementById(line.getAttribute('aria-controls') ?? '');
    expect(panel).toHaveTextContent('What the model was told');
    expect(panel).toHaveTextContent('It ships on Friday.');
    fireEvent.click(line);
    expect(panel).toHaveAttribute('aria-hidden', 'true');
  });

  it('has one line per plugin, whatever number of notes it added', () => {
    render(
      <PluginNotes
        notes={[
          { plugin: 'Calendar', text: 'One' },
          { plugin: 'Weather', text: 'Two' },
          { plugin: 'Calendar', text: 'Three' },
        ]}
      />,
    );
    expect(screen.getAllByRole('button').map(({ textContent }) => textContent)).toEqual([
      'Calendar added a note',
      'Weather added a note',
    ]);
  });
});
