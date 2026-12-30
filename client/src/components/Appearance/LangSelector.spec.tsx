import React from 'react';
import { RecoilRoot } from 'recoil';
import { render, waitFor } from '@testing-library/react';
import { clickDropdown } from 'test/dropdown';
import { LangSelector } from './Selectors';
import store from '~/store';

describe('LangSelector', () => {
  let mockOnChange;

  beforeEach(() => {
    mockOnChange = jest.fn();
  });

  it('calls onChange when the select value changes', async () => {
    const { getByRole, getByTestId, getByText } = render(
      <RecoilRoot>
        <LangSelector langcode="en-US" onChange={mockOnChange} />
      </RecoilRoot>,
    );

    expect(getByText('Language')).toBeInTheDocument();
    expect(getByRole('combobox')).toHaveTextContent('English');

    const dropdownButton = getByTestId('dropdown-menu');

    await clickDropdown(dropdownButton);

    const italianOption = getByRole('option', { name: 'Italiano' });
    await clickDropdown(italianOption);

    await waitFor(() => {
      expect(mockOnChange).toHaveBeenCalledWith('it-IT');
    });
  });

  it('shows a loading indicator while language resources load', () => {
    const { getByRole } = render(
      <RecoilRoot initializeState={({ set }) => set(store.languageLoading, true)}>
        <LangSelector langcode="en-US" onChange={mockOnChange} />
      </RecoilRoot>,
    );

    expect(getByRole('status', { name: 'Loading...' })).toBeInTheDocument();
  });
});
