import React from 'react';
import { AuthTypeEnum } from 'librechat-data-provider';
import { render, screen } from '@testing-library/react';
import { FormProvider, useForm } from 'react-hook-form';
import type { TGroundmarkIdentitySummary } from 'librechat-data-provider';
import ActionsAuth from '../ActionsAuth';

jest.mock('@librechat/client', () => {
  const pass = ({ children }: React.PropsWithChildren) => <>{children}</>;
  return {
    OGDialog: pass,
    OGDialogTrigger: pass,
    OGDialogContent: pass,
    OGDialogHeader: pass,
    OGDialogTitle: pass,
    Button: ({ children }: React.PropsWithChildren) => <button type="button">{children}</button>,
    Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    SecretInput: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
    Radio: ({ options }: { options: { value: string; label: string }[] }) => (
      <ul aria-label="auth methods">
        {options.map((option) => (
          <li key={option.value}>{option.label}</li>
        ))}
      </ul>
    ),
  };
});
jest.mock('~/hooks', () => ({ useLocalize: () => (key: string) => key }));

let mockIdentities: TGroundmarkIdentitySummary[] = [];
const mockQuery = jest.fn();
jest.mock('~/data-provider', () => ({
  useGetAgentGroundmarkQuery: (agentId?: string) => {
    mockQuery(agentId);
    return { data: { identities: mockIdentities } };
  },
}));

const identity: TGroundmarkIdentitySummary = {
  id: 'purchasing',
  domain: 'agent.example.com',
  kid: 'k1',
  keyid: 'agent.example.com#k1',
  thumbprint: 'kPrK_qmxVWaYVA9wwBF6Iuo3vVzz7TxHCTwXBygrS4k',
  audiences: [{ domain: 'supplier.example.com', operations: ['GET /agent/orders'] }],
};

function renderAuth(type: AuthTypeEnum, agentId?: string) {
  function Harness() {
    const methods = useForm({ defaultValues: { type } });
    return (
      <FormProvider {...methods}>
        <ActionsAuth agentId={agentId} />
      </FormProvider>
    );
  }
  return render(<Harness />);
}

const methods = () =>
  Array.from(screen.getByRole('list', { name: 'auth methods' }).children).map(
    (item) => item.textContent,
  );

describe('ActionsAuth Groundmark option', () => {
  beforeEach(() => {
    mockIdentities = [];
    mockQuery.mockClear();
  });

  it('is not offered when the agent has no identity', () => {
    renderAuth(AuthTypeEnum.None, 'agent_buyer');
    expect(mockQuery).toHaveBeenCalledWith('agent_buyer');
    expect(methods()).not.toContain('com_ui_groundmark');
  });

  it('is offered when librechat.yaml binds the agent an identity', () => {
    mockIdentities = [identity];
    renderAuth(AuthTypeEnum.None, 'agent_buyer');
    expect(methods()).toContain('com_ui_groundmark');
  });

  it('shows the key id, thumbprint and allowed requests when selected', () => {
    mockIdentities = [identity];
    renderAuth(AuthTypeEnum.Groundmark, 'agent_buyer');
    expect(screen.getByText('agent.example.com#k1')).toBeInTheDocument();
    expect(screen.getByText(identity.thumbprint!)).toBeInTheDocument();
    expect(screen.getByText('supplier.example.com')).toBeInTheDocument();
    expect(screen.getByText('GET /agent/orders')).toBeInTheDocument();
  });

  it('keeps the option on an Action already set to Groundmark, and says what is missing', () => {
    renderAuth(AuthTypeEnum.Groundmark, 'agent_buyer');
    expect(methods()).toContain('com_ui_groundmark');
    expect(screen.getAllByText('com_ui_groundmark_error_no_identity').length).toBeGreaterThan(0);
  });

  it('says when the key cannot be loaded', () => {
    mockIdentities = [{ ...identity, thumbprint: null }];
    renderAuth(AuthTypeEnum.Groundmark, 'agent_buyer');
    expect(screen.getByText('com_ui_groundmark_key_unavailable')).toBeInTheDocument();
  });
});
