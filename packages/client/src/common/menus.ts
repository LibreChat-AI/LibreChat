/* eslint-disable @typescript-eslint/no-explicit-any */
export type RenderProp<
  P = React.HTMLAttributes<any> & {
    ref?: React.Ref<any>;
  },
> = (props: P) => React.ReactNode;

export interface MenuItemProps {
  id?: string;
  label?: string;
  /** A second, quieter line under the label. The row then stays readable and reachable by keys
   *  while disabled, so that the line can say why. */
  description?: string;
  onClick?: (e: React.MouseEvent<HTMLButtonElement | HTMLDivElement>) => void;
  icon?: React.ReactNode;
  kbd?: string;
  /** Keys that do the same without the menu, as they should read, such as `Alt+↑`. Shown at the
   *  end of the item, except where no pointer can hover and a keyboard is unlikely. */
  shortcut?: string;
  show?: boolean;
  disabled?: boolean;
  /** The item's own press is being carried out. It is disabled and keeps the focus, so that a
   *  second press of Enter does nothing instead of reaching the next item. */
  pending?: boolean;
  separate?: boolean;
  hideOnClick?: boolean;
  dialog?: React.ReactElement;
  ariaHasPopup?:
    | boolean
    | 'dialog'
    | 'menu'
    | 'true'
    | 'false'
    | 'listbox'
    | 'tree'
    | 'grid'
    | undefined;
  ariaControls?: string;
  ariaLabel?: string;
  ariaChecked?: boolean;
  /** Role of an item that has `ariaChecked`: a checkbox by default, a radio for an exclusive choice. */
  ariaRole?: 'menuitemcheckbox' | 'menuitemradio';
  ref?: React.Ref<any>;
  className?: string;
  render?:
    | RenderProp<React.HTMLAttributes<any> & { ref?: React.Ref<any> | undefined }>
    | React.ReactElement<any, string | React.JSXElementConstructor<any>>
    | undefined;
  /** Options rendered together under a non-interactive, accessible section label. */
  groupItems?: MenuItemProps[];
  subItems?: MenuItemProps[];
  /** Submenu gutter in pixels at the default UI scale. */
  subMenuGutter?: number;
}
