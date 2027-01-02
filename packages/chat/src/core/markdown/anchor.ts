/** Dispatched directly on the moving scroll container so only that scroller updates follow state. */
export const ANCHOR_JUMP = 'chat:anchor-jump';

export type AnchorJumpDetail = {
  from: number;
  top: number;
  smooth: boolean;
};

const HIDDEN = '[inert], [hidden], [aria-hidden="true"]';
const ISOLATED_CARD =
  '[role="region"], [role="dialog"], [data-testid="wakeup-panel"], [data-subagent-tool-call], [data-tool-call-id]';
const NATIVELY_FOCUSABLE =
  'a[href], area[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), summary, [tabindex]';
const ANSWER_SCOPE = '[data-fold-column], [data-testid="message-body"], .message-render';
const MIN_CLEARANCE = 16;
const JUMP_SETTLE_MS = 700;
const activeJumps = new WeakMap<HTMLElement, { from: number; clear: () => void }>();

function stopActiveJump(container: HTMLElement): void {
  const active = activeJumps.get(container);
  if (!active) {
    return;
  }
  active.clear();
  const top = container.scrollTop;
  container.scrollTop = top;
  container.dispatchEvent(
    new CustomEvent<AnchorJumpDetail>(ANCHOR_JUMP, {
      detail: { from: active.from, top, smooth: false },
    }),
  );
}

const prefersReducedMotion = (): boolean =>
  typeof window !== 'undefined' &&
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches;

export function toFragmentHref(href: string | undefined): string | null {
  if (typeof href !== 'string') {
    return null;
  }
  const trimmed = href.trim();
  return trimmed.startsWith('#') ? trimmed : null;
}

/** Resolves `#fragment` against the current URL when `<base href>` points elsewhere. */
export function resolveFragmentHref(fragment: string): string {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return fragment;
  }
  const base = document.baseURI.split('#', 1)[0];
  const current = window.location.href.split('#', 1)[0];
  if (!base || base === current) {
    return fragment;
  }
  try {
    if (
      new URL(base).origin === window.location.origin &&
      window.location.pathname.startsWith('/')
    ) {
      return `${window.location.pathname}${window.location.search}${fragment}`;
    }
  } catch {
    /* Fall back to the full current URL if baseURI cannot be parsed. */
  }
  return `${current}${fragment}`;
}

export function syncFragmentHref(link: HTMLAnchorElement, fragment: string): void {
  const resolved = resolveFragmentHref(fragment);
  if (link.getAttribute('href') !== resolved) {
    link.setAttribute('href', resolved);
  }
}

function hasAncestor(el: HTMLElement, boundary: ParentNode, selector: string): boolean {
  const match = el.closest(selector);
  return match != null && match !== boundary && boundary.contains(match);
}

const slugify = (text: string): string =>
  text
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}\s_-]/gu, '')
    .replace(/ /g, '-');

const collapseDashes = (value: string): string => value.replace(/-+/g, '-').replace(/^-|-$/g, '');

function nextSlug(base: string, seen: Map<string, number>): string {
  let slug = base;
  let count = seen.get(base) ?? 0;
  while (seen.has(slug)) {
    count += 1;
    slug = `${base}-${count}`;
  }
  seen.set(base, count);
  seen.set(slug, 0);
  return slug;
}

function findInScope(
  scope: ParentNode,
  rawId: string,
  decodedId: string,
  skipCards = false,
): HTMLElement | null {
  const excluded = (el: HTMLElement): boolean =>
    hasAncestor(el, scope, HIDDEN) ||
    (skipCards && scope instanceof HTMLElement && hasAncestor(el, scope, ISOLATED_CARD));

  for (const el of scope.querySelectorAll<HTMLElement>('[id]')) {
    if ((el.id === rawId || el.id === decodedId) && !excluded(el)) {
      return el;
    }
  }

  const targetLower = decodedId.toLowerCase();
  const rawLower = rawId.toLowerCase();
  const targetCollapsed = collapseDashes(targetLower);
  const exactSeen = new Map<string, number>();
  const collapsedSeen = new Map<string, number>();
  let fallback: HTMLElement | null = null;

  for (const heading of scope.querySelectorAll<HTMLElement>('h1, h2, h3, h4, h5, h6')) {
    if (heading.classList.contains('sr-only') || excluded(heading)) {
      continue;
    }
    const base = slugify(heading.textContent ?? '');
    if (!base) {
      continue;
    }
    const exact = nextSlug(base, exactSeen);
    if (exact === targetLower || exact === rawLower) {
      return heading;
    }
    const collapsed = collapseDashes(base);
    if (
      collapsed &&
      fallback == null &&
      targetCollapsed &&
      nextSlug(collapsed, collapsedSeen) === targetCollapsed
    ) {
      fallback = heading;
    }
  }

  return fallback;
}

/** Finds a `#fragment` target inside its own answer/surface so duplicate IDs stay scoped. */
export function findAnchorTarget(link: HTMLAnchorElement, fragment: string): HTMLElement | null {
  const rawId = fragment.slice(1);
  if (!rawId) {
    return null;
  }
  let decodedId = rawId;
  try {
    decodedId = decodeURIComponent(rawId);
  } catch {
    /* Keep the raw fragment when percent-encoding is malformed. */
  }

  const primary = link.closest<HTMLElement>('.markdown, .prose');
  if (primary != null) {
    const direct = findInScope(primary, rawId, decodedId);
    if (direct != null) {
      return direct;
    }
    if (primary.closest(ISOLATED_CARD) == null) {
      const answer = link.closest<HTMLElement>(ANSWER_SCOPE);
      if (answer != null && answer !== primary) {
        return findInScope(answer, rawId, decodedId, true);
      }
    }
    return null;
  }

  const fallback = link.closest<HTMLElement>(`${ANSWER_SCOPE}, article`) ?? link.getRootNode();
  const root =
    fallback instanceof Element || fallback instanceof Document || fallback instanceof ShadowRoot
      ? fallback
      : null;
  return root != null ? findInScope(root, rawId, decodedId) : null;
}

function prepareTarget(target: HTMLElement): boolean {
  let deferred = false;
  const rect = target.getBoundingClientRect();
  const hasBox = rect.height > 0 || rect.width > 0;

  for (let node = target.parentElement; node != null; node = node.parentElement) {
    if (node instanceof HTMLDetailsElement && !node.open) {
      node.open = true;
      deferred = true;
    }
    if (!deferred && hasBox && node !== document.body && node !== document.documentElement) {
      const { overflowY } = getComputedStyle(node);
      if (overflowY === 'hidden' || overflowY === 'clip') {
        const bounds = node.getBoundingClientRect();
        if (rect.bottom > bounds.bottom + 1 || rect.top < bounds.top - 1) {
          deferred = true;
        }
      }
    }
  }
  return deferred;
}

export function focusAnchorTarget(target: HTMLElement): void {
  if (!target.matches(NATIVELY_FOCUSABLE)) {
    target.tabIndex = -1;
    target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
  }
  target.focus({ preventScroll: true });
}

function findScrollContainer(target: HTMLElement): HTMLElement | null {
  let node = target.parentElement;
  while (node && node !== document.body && node !== document.documentElement) {
    const { overflowY } = getComputedStyle(node);
    if (
      (overflowY === 'auto' || overflowY === 'scroll' || overflowY === 'overlay') &&
      node.scrollHeight > node.clientHeight + 1
    ) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

const scrollMargin = (el: HTMLElement | null): number => {
  const value = el != null ? parseFloat(getComputedStyle(el).scrollMarginTop) : 0;
  return Number.isFinite(value) ? value : 0;
};

function scrollToTarget(target: HTMLElement): void {
  const reduced = prefersReducedMotion();
  const container = findScrollContainer(target);
  if (container != null) {
    const containerRect = container.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const clearance = Math.max(
      MIN_CLEARANCE,
      scrollMargin(target),
      scrollMargin(target.closest<HTMLElement>('.message-render')),
    );
    if (
      targetRect.height > 0 &&
      containerRect.height > 0 &&
      targetRect.top >= containerRect.top + clearance &&
      targetRect.bottom <= containerRect.bottom
    ) {
      stopActiveJump(container);
      return;
    }
    const offset = Math.max(clearance, (container.clientHeight - targetRect.height) / 2);
    const raw = container.scrollTop + (targetRect.top - containerRect.top) - offset;
    const max = Math.max(0, container.scrollHeight - container.clientHeight);
    const top = Math.max(0, Math.min(raw, max));
    const from = container.scrollTop;
    if (Math.abs(from - top) < 1) {
      stopActiveJump(container);
      return;
    }
    const smooth = !reduced && typeof container.scrollTo === 'function';
    const detail: AnchorJumpDetail = { from, top, smooth };
    activeJumps.get(container)?.clear();
    if (smooth) {
      const onEnd = () => {
        if (container.scrollTop !== from) {
          clear();
        }
      };
      const clear = () => {
        clearTimeout(timer);
        container.removeEventListener('scrollend', onEnd);
        activeJumps.delete(container);
      };
      const timer = setTimeout(clear, JUMP_SETTLE_MS);
      container.addEventListener('scrollend', onEnd);
      activeJumps.set(container, { from, clear });
      container.dispatchEvent(new CustomEvent<AnchorJumpDetail>(ANCHOR_JUMP, { detail }));
      container.scrollTo({ top, behavior: 'smooth' });
    } else {
      container.scrollTop = top;
      container.dispatchEvent(new CustomEvent<AnchorJumpDetail>(ANCHOR_JUMP, { detail }));
    }
    return;
  }
  if (target.closest('[data-chat-panel]') != null) {
    const rect = target.getBoundingClientRect();
    if (rect.height > 0 && rect.top >= 0 && rect.bottom <= window.innerHeight) {
      return;
    }
  }
  target.scrollIntoView?.({
    block: 'center',
    inline: 'nearest',
    behavior: reduced ? 'instant' : 'smooth',
  });
}

export function jumpToAnchor(link: HTMLAnchorElement, fragment: string): boolean {
  const target = findAnchorTarget(link, fragment);
  if (target == null) {
    return false;
  }
  const deferred = prepareTarget(target);
  focusAnchorTarget(target);
  if (deferred && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      if (target.isConnected) {
        scrollToTarget(target);
      }
    });
  } else {
    scrollToTarget(target);
  }
  return true;
}
