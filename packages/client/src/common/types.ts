import { NotificationSeverity } from './enum';

/** A button on a toast. Pressing it closes the toast. */
export type ToastButton = { label: string; onClick?: () => void };

export type TShowToast = {
  message: string;
  /** A quieter line under the message, for what the message alone leaves open. */
  description?: string;
  /** The one thing to do about the message, such as Undo. It goes away with the toast, so the
   *  reader needs another way to do the same. */
  action?: ToastButton;
  /** The way out: stops the work a loading toast stands for, or declines `action`. */
  cancel?: ToastButton;
  severity?: NotificationSeverity;
  showIcon?: boolean;
  /** Milliseconds on screen. `Infinity` or 0 keeps the toast until it is closed. */
  duration?: number;
  status?: 'error' | 'success' | 'warning' | 'info' | 'loading';
  /** Names the toast, so a later call with the same id updates it in place. */
  id?: string;
};

export type Option = Record<string, unknown> & {
  label?: string;
  value: string | number | null;
};

export type OptionWithIcon = Option & { icon?: React.ReactNode };
export type DropdownValueSetter = (value: string | Option | OptionWithIcon) => void;
export type MentionOption = OptionWithIcon & {
  type: string;
  value: string;
  description?: string;
};

export interface SelectedValues {
  endpoint: string | null;
  model: string | null;
  modelSpec: string | null;
}
