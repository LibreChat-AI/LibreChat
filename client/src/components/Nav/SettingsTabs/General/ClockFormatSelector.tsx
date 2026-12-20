import { useAtom } from 'jotai';
import { Dropdown } from '@librechat/client';
import type { ClockFormatPreference } from '~/store/clockFormat';
import { clockFormatAtom } from '~/store/clockFormat';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function ClockFormatSelector() {
  const localize = useLocalize();
  const [clockFormat, setClockFormat] = useAtom(clockFormatAtom);

  const options = [
    { value: 'system', label: localize('com_nav_clock_format_system') },
    { value: '12h', label: localize('com_nav_clock_format_12h') },
    { value: '24h', label: localize('com_nav_clock_format_24h') },
  ];

  const labelId = 'clock-format-selector-label';

  return (
    <Row id={labelId} label={localize('com_nav_clock_format')}>
      <Dropdown
        value={clockFormat}
        options={options}
        onChange={(value) => setClockFormat(value as ClockFormatPreference)}
        testId="clock-format-selector"
        sizeClasses="w-[150px]"
        className="z-50"
        aria-labelledby={labelId}
      />
    </Row>
  );
}
