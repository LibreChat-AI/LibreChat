import type { SyntheticEvent } from 'react';

/** True when an element or any `.truncate` descendant clips its content. */
export function isOverflowing(element: HTMLElement): boolean {
  const targets = element.querySelectorAll<HTMLElement>('.truncate');
  if (targets.length > 0) {
    for (const target of targets) {
      if (target.scrollWidth > target.clientWidth || target.scrollHeight > target.clientHeight) {
        return true;
      }
    }
    return false;
  }
  return element.scrollWidth > element.clientWidth || element.scrollHeight > element.clientHeight;
}

export function showTooltipOnOverflow(event: SyntheticEvent<HTMLElement>): boolean {
  return isOverflowing(event.currentTarget);
}

export function suppressUnclippedFocusTooltip(event: SyntheticEvent<HTMLElement>): void {
  if (!isOverflowing(event.currentTarget)) {
    event.preventDefault();
  }
}
