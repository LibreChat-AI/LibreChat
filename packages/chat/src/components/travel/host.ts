/** The box around the message field, which a question can stand on as one box with it. */
export const hostOf = (): HTMLElement | null =>
  document.querySelector<HTMLElement>('[data-dock]')?.parentElement ?? null;

export const isDock = (home: Element | null | undefined): boolean =>
  home?.hasAttribute('data-dock') === true;

const partOf = (host: HTMLElement | null, name: string) =>
  host?.querySelector<HTMLElement>(`:scope > [data-joint-part="${name}"]`) ?? null;

export const lineOf = (host: HTMLElement | null): HTMLElement | null => partOf(host, 'line');
export const fieldOf = (host: HTMLElement | null): HTMLElement | null => partOf(host, 'field');

/** What only one element of a page may have. */
const OWN = ['id', 'name', 'data-testid', 'data-carry', 'data-joint-part'];

/** A likeness of something that leaves: nobody can press it, read it out or find it by its name. */
export function likeness(node: HTMLElement, part: string): HTMLElement {
  const layer = document.createElement('div');
  layer.setAttribute('data-joint-part', part);
  layer.setAttribute('aria-hidden', 'true');
  layer.setAttribute('inert', '');
  layer.style.height = `${node.getBoundingClientRect().height}px`;
  const copy = node.cloneNode(true) as HTMLElement;
  const typed = node.querySelectorAll('textarea');
  copy.querySelectorAll('textarea').forEach((field, index) => {
    field.value = typed[index]?.value ?? '';
  });
  [copy, ...copy.querySelectorAll(OWN.map((name) => `[${name}]`).join())].forEach((one) =>
    OWN.forEach((name) => one.removeAttribute(name)),
  );
  layer.append(copy);
  return layer;
}
