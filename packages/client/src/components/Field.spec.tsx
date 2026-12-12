import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { floatingField, floatingLabel } from './floating';
import { TextareaAutosize } from './TextareaAutosize';
import { SecretInput } from './SecretInput';
import { Textarea } from './Textarea';
import { Input } from './Input';

const FLUSH = ['border-0', 'focus-visible:ring-0', 'theme-field-fill:bg-transparent'];
const EMBEDDED = [
  'bg-surface-tertiary-alt',
  'h-auto',
  'w-full',
  'border-0',
  'p-2',
  'rounded-none',
  'text-sm',
  'text-text-primary',
  'theme-field-fill:bg-surface-tertiary-alt',
];
const FILLED = [
  'rounded-lg',
  'border',
  'border-border-light',
  'bg-surface-chat',
  'px-3',
  'py-2',
  'text-sm',
  'text-text-primary',
  'placeholder:text-text-secondary',
  'focus-visible:ring-2',
  'focus-visible:ring-text-primary',
];

describe('field variants', () => {
  it('Input flush drops the border and the focus ring', () => {
    render(<Input aria-label="name" variant="flush" />);
    const input = screen.getByLabelText('name');
    expect(input).toHaveClass(...FLUSH);
    ['border', 'focus-visible:ring-2'].forEach((name) => expect(input).not.toHaveClass(name));
  });

  it('Textarea flush is transparent with no border or ring, and embedded fills the row', () => {
    render(
      <>
        <Textarea aria-label="flush" variant="flush" />
        <Textarea aria-label="embedded" variant="embedded" />
      </>,
    );
    expect(screen.getByLabelText('flush')).toHaveClass('bg-transparent', ...FLUSH);
    expect(screen.getByLabelText('flush')).not.toHaveClass('bg-surface-secondary');
    expect(screen.getByLabelText('embedded')).toHaveClass(...EMBEDDED);
  });

  it('TextareaAutosize field takes the control outline and focus ring of a form field', () => {
    render(<TextareaAutosize aria-label="draft" variant="field" className="resize-none" />);
    expect(screen.getByLabelText('draft')).toHaveClass(
      'lc-field',
      'border-border-control',
      'focus-visible:ring-focus-control',
      'theme-field-fill:bg-field-fill',
      'resize-none',
    );
  });

  it('TextareaAutosize filled carries the compact card field exactly', () => {
    render(
      <TextareaAutosize aria-label="answer" variant="filled" className="w-full resize-none" />,
    );
    const field = screen.getByLabelText('answer');
    expect(field).toHaveClass(...FILLED, 'w-full', 'resize-none');
  });

  it('TextareaAutosize framed lets a caller override a role', () => {
    render(
      <TextareaAutosize aria-label="draft" variant="framed" className="border-border-light" />,
    );
    const field = screen.getByLabelText('draft');
    expect(field).toHaveClass('border-border-light');
    expect(field).not.toHaveClass('border-border-medium');
  });

  it('SecretInput follows the Input variants', () => {
    render(<SecretInput aria-label="key" variant="flush" />);
    expect(screen.getByLabelText('key')).toHaveClass(...FLUSH);
  });

  it('paints the floating label chip in the field fill below the border line when the theme fills fields', () => {
    expect(floatingLabel).toContain('bg-surface-primary');
    expect(floatingLabel).toContain('theme-field-fill:bg-linear-to-b');
    expect(floatingLabel).toContain('theme-field-fill:to-field-fill');
  });

  it('transitions floating fields and labels explicitly without layout top animations', () => {
    expect(floatingField).toContain('transition-colors');
    expect(floatingField).toContain('motion-reduce:transition-none');
    expect(floatingLabel).toContain('top-1/2');
    expect(floatingLabel).toContain('transition-[translate,scale,color]');
    expect(floatingLabel).toContain('motion-reduce:transition-none');
    expect(floatingLabel).not.toContain('transition-all');
    expect(floatingLabel).not.toContain('top-1.5');
    expect(floatingLabel).not.toContain('peer-placeholder-shown:top-');
    expect(floatingLabel).not.toContain('peer-focus:top-');
  });

  it('flush and embedded variants drop the base field fill in every control that carries it', () => {
    render(
      <div>
        <Input aria-label="if" variant="flush" />
        <Input aria-label="ie" variant="embedded" />
        <Textarea aria-label="tf" variant="flush" />
        <Textarea aria-label="te" variant="embedded" />
        <Textarea aria-label="tt" variant="transparent" />
        <Textarea aria-label="td" variant="document" />
      </div>,
    );
    for (const label of ['if', 'ie', 'tf', 'te', 'tt', 'td']) {
      expect(screen.getByLabelText(label).className).not.toContain('bg-field-fill');
    }
  });

  it('TextareaAutosize flush and framed keep the global textarea outline off', () => {
    render(
      <div>
        <TextareaAutosize aria-label="f" variant="flush" />
        <TextareaAutosize aria-label="r" variant="framed" />
      </div>,
    );
    expect(screen.getByLabelText('f')).toHaveClass('lc-own-focus');
    expect(screen.getByLabelText('r')).toHaveClass('lc-own-focus');
  });
});
