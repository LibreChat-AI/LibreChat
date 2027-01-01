/**
 * @jest-environment jsdom
 */
import React from 'react';
import { VIEWED_PICTURE_NOTE } from 'librechat-data-provider';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TAttachment } from 'librechat-data-provider';
import type { ReactElement } from 'react';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import { AttachmentGroup } from '../Attachment';
import { _resetImageCaches } from '../Image';
import ReadFileCall from '../ReadFileCall';

beforeAll(initEnglish);
beforeEach(_resetImageCaches);

function viewed(name: string, id = name): TAttachment {
  return {
    file_id: id,
    filename: `${id}-${name}`,
    originalName: name,
    filepath: `/images/user-1/${id}-${name}`,
    width: 1600,
    height: 900,
    messageId: 'message-1',
    toolCallId: 'call-1',
    viewed: true,
  } as TAttachment;
}

const show = (ui: ReactElement) =>
  render(
    <MessagePartsHostProvider host={{ ...createMessagePartsHost(), renderImage: undefined }}>
      {ui}
    </MessagePartsHostProvider>,
  );

describe('ViewedPictures', () => {
  it('shows each picture once, in one line, by its own name', () => {
    show(
      <AttachmentGroup
        attachments={[viewed('before.png'), viewed('after.png'), viewed('before.png')]}
      />,
    );

    expect(screen.getAllByTestId('viewed-pictures')).toHaveLength(1);
    expect(screen.getAllByRole('img').map((picture) => picture.getAttribute('alt'))).toEqual([
      'before.png',
      'after.png',
    ]);
  });

  it('opens the large view with a click on a button that the keyboard reaches', () => {
    show(<AttachmentGroup attachments={[viewed('after.png')]} />);
    const button = screen.getByRole('button', { name: 'View after.png in dialog' });
    expect(button.tagName).toBe('BUTTON');
    fireEvent.click(button);

    expect(screen.getByRole('dialog', { name: 'after.png' })).toBeInTheDocument();
  });

  it('keeps its place and says so when a picture is gone', () => {
    show(<AttachmentGroup attachments={[viewed('after.png')]} />);
    fireEvent.error(screen.getByRole('img', { name: 'after.png' }));

    expect(screen.getByRole('img', { name: 'after.png — Image unavailable' })).toBeInTheDocument();
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });
});

describe('ReadFileCall', () => {
  const step = (output: string) =>
    show(
      <ReadFileCall
        initialProgress={1}
        isSubmitting={false}
        args={{ path: 'workspace/shots/after.png' }}
        output={output}
      />,
    );

  it('says that a picture was viewed', () => {
    step('Image: workspace/shots/after.png (1385 bytes, image/png, 300x200)');
    expect(screen.getByText('Viewed after.png')).toBeInTheDocument();
  });

  it('keeps what the model is told about the picture out of the step', async () => {
    const line = 'Image: workspace/shots/after.png (1385 bytes, image/png, 300x200)';
    step(`${line}\n${VIEWED_PICTURE_NOTE}`);
    fireEvent.click(screen.getByText('Viewed after.png'));

    expect(await screen.findByText(line)).toBeInTheDocument();
    expect(screen.queryByText(/This picture is shown/)).not.toBeInTheDocument();
  });

  it('shows all of a text that begins like the line of a picture', async () => {
    step('Image: a.png (1385 bytes, image/png, 300x200)\nThe rest of the file.');
    fireEvent.click(screen.getByText('Viewed after.png'));

    expect(await screen.findByText(/The rest of the file/)).toBeInTheDocument();
  });

  it('says that anything else was read, whatever its name', () => {
    step('1 | version https://git-lfs.github.com/spec/v1');
    expect(screen.getByText('Read after.png')).toBeInTheDocument();
  });
});
