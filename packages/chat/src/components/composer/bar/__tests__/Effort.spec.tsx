/**
 * @jest-environment jsdom
 */
import React from 'react';
import { ReasoningEffort } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { SettingDefinition, TConversation } from 'librechat-data-provider';
import Effort, { effortRank, leanFor, resolveEffortLabel } from '../Effort';
import { initEnglish } from '../../../../__fixtures__/i18n';

/**
 * The thinking-level track: a radiogroup of named stops that arrow keys move along, with the
 * separate mode ranked below every level and the held thumb's lean bounded.
 */

const setting = {
  key: 'reasoning_effort',
  type: 'enum',
  default: 'low',
  options: ['auto', 'low', 'medium', 'high'],
} as SettingDefinition;

const conversation = { conversationId: 'c-1' } as TConversation;

beforeAll(async () => {
  await initEnglish();
  window.matchMedia = jest.fn(() => ({
    matches: true,
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
  })) as unknown as typeof window.matchMedia;
});

describe('Effort', () => {
  it('ranks levels in order and the separate mode below them', () => {
    expect(effortRank(setting, 'auto')).toBe(-1);
    expect(effortRank(setting, 'low')).toBe(0);
    expect(effortRank(setting, 'high')).toBe(2);
  });

  it('leans toward the pointer with growing resistance, never past its limit', () => {
    expect(leanFor(0)).toBe(0);
    expect(leanFor(5)).toBeGreaterThan(0);
    expect(leanFor(-5)).toBeLessThan(0);
    expect(leanFor(10_000)).toBeLessThan(10);
  });

  it('names a level through its mapped translation, else the capitalized value', () => {
    const mapped = { ...setting, enumMappings: { medium: 'com_ui_medium' } } as SettingDefinition;
    expect(resolveEffortLabel(mapped, 'medium', (key) => `t:${key}`)).toBe('t:com_ui_medium');
    expect(resolveEffortLabel(setting, 'medium', (key) => key)).toBe('Medium');
    expect(resolveEffortLabel(setting, 'auto', (key) => `t:${key}`)).toBe('t:com_ui_auto');
  });

  it('is a radiogroup whose arrow keys move the selection to the next stop', () => {
    const onChange = jest.fn();
    render(
      <Effort
        setting={setting}
        conversation={conversation}
        value={{ key: 'reasoning_effort', value: ReasoningEffort.low }}
        onChange={onChange}
      />,
    );

    expect(screen.getByRole('radiogroup', { name: 'Thinking' })).toBeInTheDocument();
    const checked = screen.getByRole('radio', { checked: true });
    expect(checked).toHaveAccessibleName('Low');
    fireEvent.keyDown(checked, { key: 'ArrowRight' });

    expect(onChange).toHaveBeenCalledWith({ key: 'reasoning_effort', value: 'medium' });
  });
  it('draws the stops on the rail in the separate mode, so it is not an empty track', () => {
    render(
      <Effort
        setting={setting}
        conversation={conversation}
        value={{ key: 'reasoning_effort', value: ReasoningEffort.unset }}
        onChange={jest.fn()}
      />,
    );

    expect(screen.getAllByTestId('composer-thinking-stop')).toHaveLength(3);
    expect(screen.queryByRole('radio', { checked: true })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Auto' })).toHaveAttribute('aria-pressed', 'true');
  });

  it('names the level for assistive technology without a visible label', () => {
    render(
      <Effort
        setting={setting}
        conversation={conversation}
        value={{ key: 'reasoning_effort', value: ReasoningEffort.medium }}
        onChange={jest.fn()}
      />,
    );

    expect(screen.getByRole('radio', { checked: true })).toHaveAccessibleName('Medium');
    expect(screen.queryByText('Medium')).not.toBeInTheDocument();
  });

  describe('pointer drag performance and gesture invariants', () => {
    let rafQueue: FrameRequestCallback[];
    let nextRafId: number;
    let rafSpy: jest.SpyInstance;
    let cancelRafSpy: jest.SpyInstance;

    const mockMatchMedia = (reduced: boolean) => {
      window.matchMedia = jest.fn(() => ({
        matches: reduced,
        addEventListener: jest.fn(),
        removeEventListener: jest.fn(),
      })) as unknown as typeof window.matchMedia;
    };

    const flushRaf = () => {
      const queued = rafQueue.splice(0, rafQueue.length);
      for (const cb of queued) {
        cb(16);
      }
    };

    const setupTrack = (track: HTMLElement) => {
      Object.defineProperty(track, 'clientWidth', { configurable: true, value: 244 });
      const rectSpy = jest.spyOn(track, 'getBoundingClientRect').mockReturnValue({
        left: 0,
        right: 244,
        top: 0,
        bottom: 32,
        width: 244,
        height: 32,
        x: 0,
        y: 0,
        toJSON: () => ({}),
      });
      return rectSpy;
    };

    const firePointer = (
      target: Element,
      type: 'pointerdown' | 'pointermove' | 'pointerup' | 'pointercancel',
      {
        pointerId = 1,
        pointerType = 'mouse',
        button = 0,
        clientX = 0,
      }: { pointerId?: number; pointerType?: string; button?: number; clientX?: number } = {},
    ) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, button, clientX });
      Object.defineProperty(event, 'pointerId', { value: pointerId });
      Object.defineProperty(event, 'pointerType', { value: pointerType });
      fireEvent(target, event);
    };

    beforeEach(() => {
      rafQueue = [];
      nextRafId = 1;
      rafSpy = jest.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => {
        const id = nextRafId++;
        rafQueue.push(cb);
        return id;
      });
      cancelRafSpy = jest.spyOn(window, 'cancelAnimationFrame').mockImplementation(() => {
        rafQueue.length = 0;
      });
      mockMatchMedia(false);
    });

    afterEach(() => {
      rafSpy.mockRestore();
      cancelRafSpy.mockRestore();
      mockMatchMedia(true);
    });

    it('caches track bounds on pointerdown, coalesces moves per frame, and writes direct leaf transforms without parent CSS vars', () => {
      const onChange = jest.fn();
      render(
        <Effort
          setting={setting}
          conversation={conversation}
          value={{ key: 'reasoning_effort', value: ReasoningEffort.low }}
          onChange={onChange}
        />,
      );

      const track = screen.getByRole('radiogroup', { name: 'Thinking' });
      const rectSpy = setupTrack(track);
      const fill = track.querySelector('.composer-effort-fill') as HTMLElement;
      const thumb = track.querySelector('.composer-effort-thumb') as HTMLElement;

      firePointer(track, 'pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        clientX: 20,
      });
      firePointer(track, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 110 });
      firePointer(track, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 145 });
      firePointer(track, 'pointermove', { pointerId: 1, pointerType: 'mouse', clientX: 230 });

      expect(rectSpy).toHaveBeenCalledTimes(1);
      expect(rafSpy).toHaveBeenCalledTimes(1);
      expect(onChange).not.toHaveBeenCalled();

      flushRaf();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith({ key: 'reasoning_effort', value: 'high' });
      expect(track.style.getPropertyValue('--effort-lean')).toBe('');
      expect(track.style.getPropertyValue('--effort-stretch')).toBe('');
      expect(track.style.getPropertyValue('--effort-squash')).toBe('');
      expect(thumb.style.transform).toContain('translate3d(');
      expect(fill.style.transform).toContain('translate3d(');

      firePointer(track, 'pointerup', { pointerId: 1, pointerType: 'mouse', clientX: 230 });
      expect(thumb.style.transform).toBe('');
      expect(fill.style.transform).toBe('');
    });

    it('ignores non-primary buttons and secondary multi-touch pointers', () => {
      const onChange = jest.fn();
      render(
        <Effort
          setting={setting}
          conversation={conversation}
          value={{ key: 'reasoning_effort', value: ReasoningEffort.low }}
          onChange={onChange}
        />,
      );

      const track = screen.getByRole('radiogroup', { name: 'Thinking' });
      setupTrack(track);

      firePointer(track, 'pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 2,
        clientX: 230,
      });
      flushRaf();
      expect(onChange).not.toHaveBeenCalled();

      firePointer(track, 'pointerdown', { pointerId: 10, pointerType: 'touch', clientX: 122 });
      firePointer(track, 'pointerdown', { pointerId: 11, pointerType: 'touch', clientX: 230 });
      firePointer(track, 'pointermove', { pointerId: 11, pointerType: 'touch', clientX: 230 });
      firePointer(track, 'pointerup', { pointerId: 11, pointerType: 'touch', clientX: 230 });
      flushRaf();

      expect(onChange).toHaveBeenCalledTimes(1);
      expect(onChange).toHaveBeenLastCalledWith({ key: 'reasoning_effort', value: 'medium' });
    });

    it('cancels uncommitted frames on pointercancel and handles rapid re-grab cleanly', () => {
      const onChange = jest.fn();
      render(
        <Effort
          setting={setting}
          conversation={conversation}
          value={{ key: 'reasoning_effort', value: ReasoningEffort.low }}
          onChange={onChange}
        />,
      );

      const track = screen.getByRole('radiogroup', { name: 'Thinking' });
      setupTrack(track);
      const thumb = track.querySelector('.composer-effort-thumb') as HTMLElement;

      firePointer(track, 'pointerdown', { pointerId: 1, pointerType: 'touch', clientX: 230 });
      firePointer(track, 'pointercancel', { pointerId: 1, pointerType: 'touch' });
      flushRaf();
      expect(onChange).not.toHaveBeenCalled();
      expect(thumb.style.transform).toBe('');

      // Rapid re-grab + immediate release commits synchronously on pointerup.
      firePointer(track, 'pointerdown', { pointerId: 2, pointerType: 'touch', clientX: 122 });
      firePointer(track, 'pointermove', { pointerId: 2, pointerType: 'touch', clientX: 230 });
      firePointer(track, 'pointerup', { pointerId: 2, pointerType: 'touch', clientX: 230 });
      expect(onChange).toHaveBeenCalledWith({ key: 'reasoning_effort', value: 'high' });
    });

    it('skips lean transforms while still committing stops when reduced motion is active', () => {
      mockMatchMedia(true);
      const onChange = jest.fn();
      render(
        <Effort
          setting={setting}
          conversation={conversation}
          value={{ key: 'reasoning_effort', value: ReasoningEffort.low }}
          onChange={onChange}
        />,
      );

      const track = screen.getByRole('radiogroup', { name: 'Thinking' });
      setupTrack(track);
      const thumb = track.querySelector('.composer-effort-thumb') as HTMLElement;
      const fill = track.querySelector('.composer-effort-fill') as HTMLElement;

      firePointer(track, 'pointerdown', {
        pointerId: 1,
        pointerType: 'mouse',
        button: 0,
        clientX: 140,
      });
      flushRaf();

      expect(onChange).toHaveBeenCalledWith({ key: 'reasoning_effort', value: 'medium' });
      expect(thumb.style.transform).toBe('');
      expect(fill.style.transform).toBe('');
    });
  });
});
