/**
 * The drawer collapses on Escape, but menus opened from inside it portal out,
 * so their Escape reaches the same document listener. This pins which menus
 * count as "open" — the account menu stays mounted and merely `hidden` when
 * closed, so matching on presence alone would suppress Escape permanently.
 */
const OPEN_POPUP =
  '[role="menu"]:not([hidden]), [role="listbox"]:not([hidden]), [role="combobox"][aria-expanded="true"]';

const addMenu = ({ hidden }: { hidden: boolean }) => {
  const menu = document.createElement('div');
  menu.setAttribute('role', 'menu');
  if (hidden) {
    menu.setAttribute('hidden', '');
  }
  document.body.appendChild(menu);
  return menu;
};

describe('drawer Escape guard', () => {
  afterEach(() => {
    document.body.innerHTML = '';
  });

  it('stands down while a menu is open', () => {
    addMenu({ hidden: false });

    expect(document.querySelector(OPEN_POPUP)).not.toBeNull();
  });

  it('stands down while a listbox or expanded combobox is open', () => {
    const listbox = document.createElement('div');
    listbox.setAttribute('role', 'listbox');
    document.body.appendChild(listbox);
    expect(document.querySelector(OPEN_POPUP)).not.toBeNull();

    listbox.setAttribute('hidden', '');
    expect(document.querySelector(OPEN_POPUP)).toBeNull();

    const combo = document.createElement('button');
    combo.setAttribute('role', 'combobox');
    combo.setAttribute('aria-expanded', 'true');
    document.body.appendChild(combo);
    expect(document.querySelector(OPEN_POPUP)).not.toBeNull();

    combo.setAttribute('aria-expanded', 'false');
    expect(document.querySelector(OPEN_POPUP)).toBeNull();
  });

  it('still collapses the drawer when a closed menu lingers in the DOM', () => {
    addMenu({ hidden: true });

    expect(document.querySelector(OPEN_POPUP)).toBeNull();
  });

  it('collapses the drawer when no menu exists at all', () => {
    expect(document.querySelector(OPEN_POPUP)).toBeNull();
  });

  it('stands down when an open menu sits alongside a closed one', () => {
    addMenu({ hidden: true });
    addMenu({ hidden: false });

    expect(document.querySelector(OPEN_POPUP)).not.toBeNull();
  });
});
