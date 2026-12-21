import { render, screen } from '@testing-library/react';
import MemoryUsage from '../MemoryUsage';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string, values?: Record<string, string>) =>
    values ? `${key} ${values[0]} / ${values[1]}` : key,
}));

describe('MemoryUsage', () => {
  it('shows the tokens used against the limit', () => {
    render(<MemoryUsage percentage={45} tokenLimit={10000} totalTokens={4500} />);
    expect(screen.getByTestId('memory-usage-value')).toHaveTextContent('4,500 / 10,000');
    expect(screen.getByTestId('memory-usage-value')).toHaveClass('text-text-primary');
  });

  it('turns to the warning tone near the limit and the danger tone at it', () => {
    const { rerender } = render(
      <MemoryUsage percentage={92} tokenLimit={1000} totalTokens={920} />,
    );
    expect(screen.getByTestId('memory-usage-value')).toHaveClass('text-status-warning');

    rerender(<MemoryUsage percentage={120} tokenLimit={1000} totalTokens={1200} />);
    expect(screen.getByTestId('memory-usage-value')).toHaveClass('text-status-error');
  });
});
