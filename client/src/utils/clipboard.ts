import copy from 'copy-to-clipboard';

const format = 'text/plain';

/** Start the permission check in the key event, before a slow render supplies the text. */
export function prepareTextCopy(): ((text: string) => void) | undefined {
  if (typeof ClipboardItem !== 'function' || typeof navigator.clipboard?.write !== 'function') {
    return;
  }

  let text = '';
  let finish!: (text: string) => void;
  const data = new Promise<Blob>((resolve, reject) => {
    finish = (value) => {
      text = value;
      if (value === '') {
        reject(new Error('No text to copy'));
      } else {
        resolve(new Blob([value], { type: format }));
      }
    };
  });
  // A browser may deny the write without ever consuming the item's data.
  void data.catch(() => {});
  try {
    void navigator.clipboard.write([new ClipboardItem({ [format]: data })]).catch(() => {
      if (text !== '' && navigator.userActivation?.isActive !== false) {
        copy(text, { format });
      }
    });
  } catch {
    return;
  }
  return finish;
}
