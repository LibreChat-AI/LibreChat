/**
 * Pinning moves a row between the Pinned and the full list, which remounts it, so the
 * focused pin button leaves the DOM. Once the menu has re-rendered, focus the row's new
 * instance, else the menu's search field, else the menu itself, so the keyboard stays
 * in the open picker.
 */
export default function keepPinFocus(button: HTMLElement, key: string) {
  const menu = button.closest<HTMLElement>('[data-dialog]');
  if (!menu) {
    return;
  }
  requestAnimationFrame(() => {
    if (!menu.isConnected || menu.contains(document.activeElement)) {
      return;
    }
    const row = Array.from(menu.querySelectorAll<HTMLElement>('[data-pin-key]')).find(
      (item) => item.dataset.pinKey === key,
    );
    (row ?? menu.querySelector<HTMLElement>('[role="combobox"]') ?? menu).focus();
  });
}
