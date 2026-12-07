/**
 * @jest-environment jsdom
 */
import { render, screen } from '@testing-library/react';
import HeaderLabel, {
  getHeaderHoverLabel,
  getHeaderModelName,
  resolveHeaderHoverLabel,
} from '../HeaderLabel';
import { initEnglish } from '../../../__fixtures__/i18n';

beforeAll(initEnglish);

describe('getHeaderModelName', () => {
  it('prefers a real model over an agent document id', () => {
    expect(getHeaderModelName('agent_abc', 'gemma4:12b-it-qat')).toBe('gemma4:12b-it-qat');
  });

  it('returns nothing when only an agent id is available', () => {
    expect(getHeaderModelName('agent_abc')).toBeUndefined();
  });

  /* An Assistants-endpoint message keys the assistant map by `assistant.id`, so
     its `model` field holds an `asst_` id rather than a model name. */
  it('prefers a real model over an assistant document id', () => {
    expect(getHeaderModelName(undefined, 'gpt-4o', 'asst_abc')).toBe('gpt-4o');
  });

  it('returns nothing when only an assistant id is available', () => {
    expect(getHeaderModelName(undefined, undefined, 'asst_abc')).toBeUndefined();
  });
});

describe('getHeaderHoverLabel', () => {
  it('falls through to the model when the sender is not a configured label', () => {
    expect(getHeaderHoverLabel(false, 'agent_abc', 'gemma4:12b-it-qat')).toBe('gemma4:12b-it-qat');
    expect(getHeaderHoverLabel(undefined, 'gemma4:12b-it-qat')).toBe('gemma4:12b-it-qat');
  });

  /* A preset or model spec that configured the sender has chosen what the header
     says; the hover swap must not reveal the model it stands in for. */
  it('withholds the model when the sender is a configured label', () => {
    expect(getHeaderHoverLabel(true, 'z-ai/glm-5.3-flash')).toBeUndefined();
    expect(getHeaderHoverLabel(true, 'agent_abc', 'z-ai/glm-5.3-flash')).toBeUndefined();
  });
});

describe('resolveHeaderHoverLabel', () => {
  const endpointsConfig = {
    Gateway: {
      order: 0,
      modelLabels: { 'claude-opus-4-8': 'Opus 4.8', blank: '   ' },
    },
    agents: {
      order: 1,
      modelLabels: { 'claude-opus-4-8': 'Hidden Agent Model' },
    },
  };

  it('substitutes a configured model label for a custom endpoint', () => {
    expect(resolveHeaderHoverLabel(endpointsConfig, 'Gateway', false, 'claude-opus-4-8')).toBe(
      'Opus 4.8',
    );
  });

  it('falls back to the raw model id when no label or a blank label is set', () => {
    expect(resolveHeaderHoverLabel(endpointsConfig, 'Gateway', false, 'claude-sonnet-4-6')).toBe(
      'claude-sonnet-4-6',
    );
    expect(resolveHeaderHoverLabel(endpointsConfig, 'Gateway', false, 'blank')).toBe('blank');
  });

  it('withholds the hover label when the sender is configured or endpoint is agents', () => {
    expect(
      resolveHeaderHoverLabel(endpointsConfig, 'Gateway', true, 'claude-opus-4-8'),
    ).toBeUndefined();
    expect(resolveHeaderHoverLabel(endpointsConfig, 'agents', false, 'claude-opus-4-8')).toBe(
      'claude-opus-4-8',
    );
  });
});

describe('HeaderLabel', () => {
  it('renders only the provider when there is no model to show', () => {
    render(<HeaderLabel label="Ollama" />);

    expect(screen.getByText('Ollama')).toBeVisible();
    expect(screen.queryByText('gemma4:12b-it-qat')).not.toBeInTheDocument();
  });

  it('keeps the model in the slot for a hover swap', () => {
    render(<HeaderLabel label="Ollama" hoverLabel="gemma4:12b-it-qat" />);

    expect(screen.getByText('Ollama')).toBeVisible();
    expect(screen.getByText('gemma4:12b-it-qat')).toHaveAttribute('aria-hidden', 'true');
  });

  /* A pointer swap alone would strand a sighted keyboard user, who reaches the
     row by focus. `.message-render` carries the `group` this keys off. */
  it('also swaps the model in when the message row takes keyboard focus', () => {
    render(<HeaderLabel label="Ollama" hoverLabel="gemma4:12b-it-qat" />);

    const self = 'group-focus-visible';
    const descendant = 'grouped-keyboard-focus';

    const provider = screen.getByText('Ollama').className;
    const model = screen.getByText('gemma4:12b-it-qat').className;

    expect(provider).toContain(`${self}:opacity-0`);
    expect(provider).toContain(`${descendant}:opacity-0`);
    expect(model).toContain(`${self}:opacity-100`);
    expect(model).toContain(`${descendant}:opacity-100`);
  });

  /* Clicking a tool card inside the row leaves focus on it. `:focus-within`
     would hold the model in place with the pointer nowhere near the row. */
  it('does not key the swap off plain focus-within', () => {
    render(<HeaderLabel label="Ollama" hoverLabel="gemma4:12b-it-qat" />);

    expect(screen.getByText('Ollama').className).not.toContain('group-focus-within:');
    expect(screen.getByText('gemma4:12b-it-qat').className).not.toContain('group-focus-within:');
  });

  /* Screen readers never move the visual focus, so the model also has to reach
     assistive tech through text that is never hidden. */
  it('names the model in text that does not depend on hover', () => {
    render(<HeaderLabel label="Ollama" hoverLabel="gemma4:12b-it-qat" />);

    const announced = screen.getByText('Model: gemma4:12b-it-qat');

    expect(announced).toHaveClass('sr-only');
    expect(announced).not.toHaveAttribute('aria-hidden');
  });
});
