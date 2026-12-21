/** Keep the shell inside the visible viewport when a touch keyboard does not resize the layout. */
export default function fitViewport(shell: HTMLElement): () => void {
  const viewport = window.visualViewport;
  if (!viewport || !window.matchMedia('(any-pointer: coarse)').matches) {
    return () => undefined;
  }

  let frame: number | undefined;
  let height = 0;
  let top = 0;
  const update = () => {
    frame = undefined;
    // Pinch zoom belongs to the browser. If the layout already shrank, leave 100dvh in charge.
    const visible = viewport.height;
    const nextHeight = viewport.scale === 1 && visible + 1 < window.innerHeight ? visible : 0;
    const nextTop = nextHeight > 0 ? Math.max(0, viewport.pageTop) : 0;
    if (height !== nextHeight) {
      height = nextHeight;
      if (height > 0) {
        shell.style.setProperty('--shell-visible-height', `${height}px`);
      } else {
        shell.style.removeProperty('--shell-visible-height');
      }
    }
    if (top !== nextTop) {
      top = nextTop;
      if (top > 0) {
        shell.style.setProperty('--shell-visible-top', `${top}px`);
      } else {
        shell.style.removeProperty('--shell-visible-top');
      }
    }
  };
  const schedule = () => {
    frame ??= window.requestAnimationFrame(update);
  };
  update();
  viewport.addEventListener('resize', schedule);
  viewport.addEventListener('scroll', schedule);
  window.addEventListener('resize', schedule);
  window.addEventListener('scroll', schedule);
  return () => {
    if (frame != null) {
      window.cancelAnimationFrame(frame);
    }
    viewport.removeEventListener('resize', schedule);
    viewport.removeEventListener('scroll', schedule);
    window.removeEventListener('resize', schedule);
    window.removeEventListener('scroll', schedule);
    shell.style.removeProperty('--shell-visible-height');
    shell.style.removeProperty('--shell-visible-top');
  };
}
