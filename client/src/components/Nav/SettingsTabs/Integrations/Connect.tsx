import { useState } from 'react';
import { Button, ChoiceCards, Spinner } from '@librechat/client';
import { ExternalLink, Globe, KeyRound, Lock, User } from 'lucide-react';
import type { IntegrationFeature } from 'librechat-data-provider';
import type { ChoiceCardOption } from '@librechat/client';
import type { useIntegrationSignIn } from './Accounts';
import Tokens from '~/components/Events/Tokens';
import { Collapse } from '~/components/ui';
import { useLocalize } from '~/hooks';

interface Props {
  features: readonly IntegrationFeature[];
  tokens: boolean;
  privateOption: boolean;
  signIn: ReturnType<typeof useIntegrationSignIn>;
  onCancel: () => void;
  onAdded: () => void;
}
export default function Connect(props: Props) {
  const { features, tokens, privateOption, signIn, onCancel, onAdded } = props;
  const localize = useLocalize();
  const [choice, select] = useState('public');
  const options: ChoiceCardOption[] = [];
  const card = (value: string, label: string, Icon: typeof Globe) => ({
    value,
    label,
    icon: <Icon className="size-4" aria-hidden />,
  });
  const first = localize(privateOption ? 'com_ui_github_public' : 'com_ui_github_sign_in');
  if (features.length) options.push(card('public', first, privateOption ? Globe : User));
  if (privateOption) options.push(card('private', localize('com_ui_github_private_short'), Lock));
  if (tokens) options.push(card('token', localize('com_ui_github_token'), KeyRound));
  const value = options.find((option) => option.value === choice)?.value ?? options[0]?.value;
  const cancel = (
    <Button type="button" variant="outline" onClick={onCancel}>
      {localize('com_ui_cancel')}
    </Button>
  );
  return (
    <div className="flex flex-col">
      {options.length > 1 && (
        <ChoiceCards
          disabled={signIn.busy}
          aria-label={localize('com_ui_events_connect_github')}
          options={options}
          value={value}
          onChange={select}
        />
      )}
      {tokens && (
        <Collapse className={options.length > 1 ? 'mt-5' : undefined} open={value === 'token'}>
          <Tokens cancel={cancel} onAdded={onAdded} />
        </Collapse>
      )}
      {value !== 'token' && (
        <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
          {cancel}
          <Button
            className="ms-auto max-w-full whitespace-normal"
            type="button"
            variant="submit"
            disabled={signIn.busy}
            onClick={() => signIn.start(features, undefined, value === 'private')}
          >
            {signIn.busy && <Spinner className="size-4" />}
            {localize(signIn.waiting ? 'com_ui_github_waiting' : 'com_ui_github_continue')}
            <ExternalLink className="size-4" aria-hidden />
          </Button>
        </div>
      )}
    </div>
  );
}
