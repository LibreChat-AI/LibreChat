/**
 * @jest-environment jsdom
 */
import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import type { TSkillLearningStamp } from 'librechat-data-provider';
import type { SkillUndoResult } from '../../../react/host';
import { createMessagePartsHost } from '../../../__fixtures__/partsHost';
import { MessagePartsHostProvider } from '../../../react/host';
import { initEnglish } from '../../../__fixtures__/i18n';
import SkillLearning from '../SkillLearning';

beforeAll(initEnglish);

const undo = jest.fn<Promise<SkillUndoResult>, [TSkillLearningStamp]>();
const open = jest.fn();
const host = createMessagePartsHost({ useSkillUndo: () => ({ undo, open }) });

const stamp: TSkillLearningStamp = {
  skillId: 'skill1',
  fromVersion: 2,
  toVersion: 3,
  mode: 'automatic',
  verdict: 'automatic',
};

const renderStamp = (value: TSkillLearningStamp) =>
  render(
    <MessagePartsHostProvider host={host}>
      <SkillLearning stamp={value} />
    </MessagePartsHostProvider>,
  );

describe('SkillLearning', () => {
  beforeEach(() => {
    undo.mockReset();
    open.mockReset();
  });

  it('undoes an automatic edit', async () => {
    undo.mockResolvedValue('done');
    renderStamp(stamp);
    expect(screen.getByText('Skill improved')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));

    expect(await screen.findByText('Change undone')).toBeInTheDocument();
    expect(undo).toHaveBeenCalledWith(stamp);
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('points to the history when the skill changed since', async () => {
    undo.mockResolvedValue('conflict');
    renderStamp(stamp);

    fireEvent.click(screen.getByRole('button', { name: 'Undo' }));
    fireEvent.click(await screen.findByRole('button', { name: 'View history' }));

    expect(screen.getByText(/nothing was undone/)).toBeInTheDocument();
    expect(open).toHaveBeenCalledWith('skill1');
  });

  it('labels a reviewed edit without offering Undo', () => {
    renderStamp({ ...stamp, verdict: 'review' });
    expect(screen.getByText('Skill updated after review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();
  });

  it('says an edit was queued, offers the skill and no Undo', () => {
    renderStamp({
      skillId: 'skill1',
      fromVersion: 2,
      mode: 'automatic',
      verdict: 'suggested',
      held: 'tainted',
    });
    expect(screen.getByText('Change suggested for review')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Undo' })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Open skill' }));

    expect(open).toHaveBeenCalledWith('skill1');
  });
});
