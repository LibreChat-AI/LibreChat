import { render, screen } from '@testing-library/react';
import MemoryUsage from '../MemoryUsage';

jest.mock('~/hooks', () => ({
  useLocalize: () => (key: string) => key,
}));

describe('MemoryUsage', () => {
  it('renders exact percentages up to 100%', () => {
    const { rerender } = render(
      <MemoryUsage percentage={42} tokenLimit={1000} totalTokens={420} />,
    );
    const ring = screen.getByRole('img', {
      name: /42% com_ui_used \(420 \/ 1,000 com_ui_tokens\)/,
    });
    expect(ring).toHaveTextContent('42%');

    rerender(<MemoryUsage percentage={100} tokenLimit={1000} totalTokens={1000} />);
    const fullRing = screen.getByRole('img', {
      name: /100% com_ui_used \(1,000 \/ 1,000 com_ui_tokens\)/,
    });
    expect(fullRing).toHaveTextContent('100%');
  });

  it('keeps readings above 100% visually contained as 99%+ while retaining the real percentage in accessible text', () => {
    render(<MemoryUsage percentage={142} tokenLimit={1000} totalTokens={1420} />);
    const ring = screen.getByRole('img', {
      name: /142% com_ui_used \(1,420 \/ 1,000 com_ui_tokens\)/,
    });
    expect(ring).toHaveTextContent('99%+');
  });
});
