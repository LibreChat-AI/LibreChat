import { Component, createRef } from 'react';
import type { ReactElement, RefObject } from 'react';
import type { Sight } from '../travel';
import { hostOf, likeness, settle, sightOf } from '../travel';
import { LANDED, isMoving } from '../../react/travel';

/** How long an answered question is still seen. */
const LEAVE_MS = 150;

type Props = {
  /** The question on the message field, or nothing. */
  call: string | null;
  /** The conversation. A question of another one leaves without moving. */
  scope?: string;
  /** The look of the box around the question and the field. */
  box: string;
};

type Before = { sight: Sight; copy: HTMLElement };

/**
 * An answered question leaves the page together with its place on the message field. Only at that
 * moment is it still known how the page looked before, so the box can close over the gap instead of
 * being gone, while a likeness of the question fades.
 */
export default class Leaving extends Component<Props> {
  mark: RefObject<HTMLSpanElement> = createRef<HTMLSpanElement>();

  getSnapshotBeforeUpdate({ call, scope }: Props): Before | null {
    /** One that is on its way back to the chat is still a question. */
    if (call == null || this.props.call != null || isMoving()) return null;
    if (this.props.scope != null && this.props.scope !== scope) return null;
    const card = hostOf()?.querySelector<HTMLElement>('[data-dock] > [data-traveller]');
    const sight = card == null ? null : sightOf(call);
    return card == null || sight == null ? null : { sight, copy: likeness(card, 'leaving') };
  }

  componentDidUpdate({ call }: Props, _state: unknown, before: Before | null): void {
    const surface = this.mark.current?.parentElement;
    if (call == null || before == null || surface == null) return;
    const { sight, copy } = before;
    const box = document.createElement('span');
    if (surface.querySelector(':scope > [data-joint-part="line"]') == null) {
      box.setAttribute('data-joint-part', 'line');
      box.className = `pointer-events-none ${this.props.box}`;
      surface.prepend(box);
    }
    surface.append(copy);
    const clear = () => box.remove();
    document.addEventListener(LANDED, clear, { once: true });
    if (!settle(call, sight)) {
      document.removeEventListener(LANDED, clear);
      box.remove();
    }
    copy
      .animate([{ opacity: 1 }, { opacity: 0 }], { duration: LEAVE_MS, fill: 'forwards' })
      .addEventListener('finish', () => copy.remove());
  }

  render(): ReactElement {
    return <span ref={this.mark} hidden />;
  }
}
