export interface SplitFilename {
  stem: string;
  extension: string;
}

/**
 * Splits a filename into its display stem and extension suffix so long names keep
 * their extension visible without misclassifying dotfiles, trailing dots, or prose
 * containing spaces after a period.
 */
export function splitFilename(filename: string): SplitFilename {
  if (!filename) {
    return { stem: '', extension: '' };
  }
  const dotIndex = filename.lastIndexOf('.');
  if (dotIndex <= 0 || dotIndex === filename.length - 1) {
    return { stem: filename, extension: '' };
  }
  const stem = filename.slice(0, dotIndex);
  const extension = filename.slice(dotIndex);
  if (/^\.+$/.test(stem) || /[\s/\\]/.test(extension)) {
    return { stem: filename, extension: '' };
  }
  return { stem, extension };
}

/** True when an element or any marked truncation descendant clips its content beyond 1px rounding. */
export function isTextOverflowing(element: HTMLElement): boolean {
  const targets = element.querySelectorAll<HTMLElement>('[data-overflow-target]');
  if (targets.length > 0) {
    for (const target of targets) {
      if (
        target.scrollWidth > target.clientWidth + 1 ||
        target.scrollHeight > target.clientHeight + 1
      ) {
        return true;
      }
    }
    return false;
  }
  return (
    element.scrollWidth > element.clientWidth + 1 || element.scrollHeight > element.clientHeight + 1
  );
}
