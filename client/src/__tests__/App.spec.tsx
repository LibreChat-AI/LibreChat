import { useState } from 'react';
import { act, fireEvent, screen } from '@testing-library/react';
import { QueryKeys, TERMS_NOT_ACCEPTED_CODE } from 'librechat-data-provider';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';

jest.mock('librechat-data-provider', () => {
  const actual = jest.requireActual('librechat-data-provider');
  return {
    ...actual,
    dataService: { ...actual.dataService, getStartupConfig: () => Promise.resolve({}) },
  };
});

/** The route table is replaced by one view; every provider above it is the app's own. */
jest.mock('~/routes', () => {
  const { createElement } = jest.requireActual('react');
  const { createMemoryRouter } = jest.requireActual('react-router-dom');
  const View = () => createElement(MockView);
  return { router: createMemoryRouter([{ path: '/', element: createElement(View) }]) };
});

/** Developer tooling, not part of what a person uses. */
jest.mock('~/components/QueryDevtoolsGate', () => () => null);

let mockTermsReads = 0;

function MockView() {
  const client = useQueryClient();
  const [refused, setRefused] = useState(false);
  const loaded = useQuery(['loaded'], () => 'loaded before', { staleTime: Infinity });
  const terms = useQuery([QueryKeys.userTerms], () => ++mockTermsReads, { staleTime: Infinity });
  const refusal = useQuery(['refused'], () => Promise.reject({ response: { status: 401 } }), {
    enabled: refused,
    retry: false,
  });
  const accept = useMutation(() =>
    Promise.reject({ response: { status: 403, data: { code: TERMS_NOT_ACCEPTED_CODE } } }),
  );

  return (
    <>
      <p>{loaded.data}</p>
      <p>{`terms read ${terms.data}`}</p>
      <p>{refusal.isError ? 'request refused' : 'no refusal'}</p>
      <button onClick={() => setRefused(true)}>{'Refuse one request'}</button>
      <button onClick={() => client.setQueryData(['loaded'], 'written after')}>{'Write'}</button>
      <button onClick={() => accept.mutate()}>{'Send without terms'}</button>
    </>
  );
}

beforeAll(async () => {
  document.body.innerHTML = '<div id="root"></div>';
  await act(async () => {
    jest.requireActual('../main');
  });
  /** Booting the app compiles everything its providers import. */
}, 60_000);

it('keeps loaded views connected to the query cache after a refused request', async () => {
  expect(await screen.findByText('loaded before')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Refuse one request' }));
  expect(await screen.findByText('request refused')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Write' }));
  expect(await screen.findByText('written after')).toBeInTheDocument();
});

it('reads the terms status again when a change is refused for unaccepted terms', async () => {
  expect(await screen.findByText('terms read 1')).toBeInTheDocument();

  fireEvent.click(screen.getByRole('button', { name: 'Send without terms' }));

  expect(await screen.findByText('terms read 2')).toBeInTheDocument();
});
