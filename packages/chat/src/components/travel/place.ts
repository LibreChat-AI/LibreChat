type Movable = ParentNode & { moveBefore?: (node: Node, child: Node | null) => void };

/** Moves a node without taking it out of the page, where the browser can do that. */
function moveWhole(node: HTMLElement, into: Movable): boolean {
  if (into.moveBefore == null || !node.isConnected || !into.isConnected) return false;
  try {
    into.moveBefore(node, null);
    return true;
  } catch {
    return false;
  }
}

/**
 * Puts a node somewhere else in the page and leaves what is in it as it was: the focus, the cursor
 * in a text, and how far its lists were scrolled. A browser that has to take it out for that drops
 * all three.
 */
export default function place(node: HTMLElement, into: ParentNode): void {
  if (node.parentNode === into) return;
  const { activeElement: active } = document;
  const focused = active instanceof HTMLElement && node.contains(active) ? active : null;
  const field =
    focused instanceof HTMLTextAreaElement || focused instanceof HTMLInputElement ? focused : null;
  const [start, end] = [field?.selectionStart ?? null, field?.selectionEnd ?? null];
  const scrolled = Array.from(node.querySelectorAll<HTMLElement>('*'))
    .filter((part) => part.scrollTop > 0)
    .map((part) => [part, part.scrollTop] as const);

  if (!moveWhole(node, into)) into.append(node);

  scrolled.forEach(([part, top]) => {
    if (part.scrollTop !== top) part.scrollTop = top;
  });
  if (focused == null || document.activeElement === focused) return;
  focused.focus({ preventScroll: true });
  if (field != null && start != null) field.setSelectionRange(start, end);
}
