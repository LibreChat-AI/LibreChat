import { Switch } from '@librechat/client';
import { WritableAtom, useAtom } from 'jotai';
import { RecoilState, useRecoilState } from 'recoil';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

type LocalizeFn = ReturnType<typeof useLocalize>;
type LocalizeKey = Parameters<LocalizeFn>[0];

interface ToggleSwitchProps {
  stateAtom: RecoilState<boolean> | WritableAtom<boolean, [boolean], void>;
  localizationKey: LocalizeKey;
  hoverCardText?: LocalizeKey;
  /** A short line under the label, which also describes the switch to a screen reader. */
  description?: string;
  /** Rendered after the label, outside its accessible name (for example a Beta pill). */
  badge?: React.ReactNode;
  switchId: string;
  onCheckedChange?: (value: boolean) => void;
  showSwitch?: boolean;
  disabled?: boolean;
}

type ViewProps = Omit<ToggleSwitchProps, 'stateAtom' | 'showSwitch'> & {
  checked: boolean;
  setChecked: (value: boolean) => void;
};

function isRecoilState<T>(atom: unknown): atom is RecoilState<T> {
  return atom != null && typeof atom === 'object' && 'key' in atom;
}

function ToggleRow({
  checked,
  setChecked,
  localizationKey,
  hoverCardText,
  description,
  badge,
  switchId,
  onCheckedChange,
  disabled = false,
}: ViewProps) {
  const localize = useLocalize();
  const labelId = `${switchId}-label`;
  const descriptionId = `${switchId}-description`;

  const handleCheckedChange = (value: boolean) => {
    setChecked(value);
    onCheckedChange?.(value);
  };

  return (
    <Row
      id={labelId}
      htmlFor={switchId}
      label={localize(localizationKey)}
      badge={badge}
      info={hoverCardText ? localize(hoverCardText) : undefined}
      description={description != null ? <span id={descriptionId}>{description}</span> : undefined}
    >
      <Switch
        id={switchId}
        checked={checked}
        onCheckedChange={handleCheckedChange}
        disabled={disabled}
        data-testid={switchId}
        aria-labelledby={labelId}
        aria-describedby={description != null ? descriptionId : undefined}
      />
    </Row>
  );
}

const RecoilToggle: React.FC<
  Omit<ToggleSwitchProps, 'stateAtom'> & { stateAtom: RecoilState<boolean> }
> = ({ stateAtom, ...props }) => {
  const [checked, setChecked] = useRecoilState(stateAtom);
  return <ToggleRow {...props} checked={checked} setChecked={setChecked} />;
};

const JotaiToggle: React.FC<
  Omit<ToggleSwitchProps, 'stateAtom'> & { stateAtom: WritableAtom<boolean, [boolean], void> }
> = ({ stateAtom, ...props }) => {
  const [checked, setChecked] = useAtom(stateAtom);
  return <ToggleRow {...props} checked={checked} setChecked={setChecked} />;
};

const ToggleSwitch: React.FC<ToggleSwitchProps> = (props) => {
  const { stateAtom, showSwitch = true } = props;

  if (!showSwitch) {
    return null;
  }

  if (isRecoilState(stateAtom)) {
    return <RecoilToggle {...props} stateAtom={stateAtom as RecoilState<boolean>} />;
  }

  return <JotaiToggle {...props} stateAtom={stateAtom as WritableAtom<boolean, [boolean], void>} />;
};

export default ToggleSwitch;
