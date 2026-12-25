import { useAtom } from 'jotai';
import { Dropdown } from '@librechat/client';
import { duringRunActionAtom } from '~/store/duringRun';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';

export default function DuringRunAction() {
  const [action, setAction] = useAtom(duringRunActionAtom);
  const localize = useLocalize();
  const labelId = 'during-run-action-label';

  return (
    <Row
      id={labelId}
      label={localize('com_nav_during_run_action')}
      info={localize('com_nav_info_during_run_action')}
    >
      <Dropdown
        value={action}
        options={[
          { value: 'steer', label: localize('com_ui_steer') },
          { value: 'interrupt', label: localize('com_ui_interrupt_steer') },
          { value: 'queue', label: localize('com_ui_queue') },
        ]}
        onChange={(value) => {
          if (value === 'steer' || value === 'interrupt' || value === 'queue') setAction(value);
        }}
        className="z-50"
        testId="duringRunAction"
        aria-labelledby={labelId}
      />
    </Row>
  );
}
