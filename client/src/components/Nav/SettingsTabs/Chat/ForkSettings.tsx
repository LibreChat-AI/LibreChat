import { useRecoilState } from 'recoil';
import { Dropdown, Switch } from '@librechat/client';
import { ForkOptions } from 'librechat-data-provider';
import Row from '~/components/Nav/Settings/Row';
import { useLocalize } from '~/hooks';
import store from '~/store';

export const ForkSettings = () => {
  const localize = useLocalize();
  const [forkSetting, setForkSetting] = useRecoilState(store.forkSetting);
  const [splitAtTarget, setSplitAtTarget] = useRecoilState(store.splitAtTarget);
  const [remember, setRemember] = useRecoilState<boolean>(store.rememberDefaultFork);

  const forkOptions = [
    { value: ForkOptions.DIRECT_PATH, label: localize('com_ui_fork_visible') },
    { value: ForkOptions.INCLUDE_BRANCHES, label: localize('com_ui_fork_branches') },
    { value: ForkOptions.TARGET_LEVEL, label: localize('com_ui_fork_all_target') },
  ];

  return (
    <>
      <Row
        id="remember-default-fork-label"
        htmlFor="rememberDefaultFork"
        label={localize('com_ui_fork_default')}
      >
        <Switch
          id="rememberDefaultFork"
          checked={remember}
          onCheckedChange={setRemember}
          data-testid="rememberDefaultFork"
          aria-labelledby="remember-default-fork-label"
        />
      </Row>
      {remember && (
        <Row
          id="fork-change-default-label"
          label={localize('com_ui_fork_change_default')}
          info={localize('com_nav_info_fork_change_default')}
        >
          <Dropdown
            value={forkSetting}
            onChange={setForkSetting}
            options={forkOptions}
            sizeClasses="w-[min(12.5rem,90vw)]"
            testId="fork-setting-dropdown"
            className="z-[50]"
            aria-labelledby="fork-change-default-label"
          />
        </Row>
      )}
      <Row
        id="split-at-target-label"
        htmlFor="splitAtTarget"
        label={localize('com_ui_fork_split_target_setting')}
        info={localize('com_nav_info_fork_split_target_setting')}
      >
        <Switch
          id="splitAtTarget"
          checked={splitAtTarget}
          onCheckedChange={setSplitAtTarget}
          data-testid="splitAtTarget"
          aria-labelledby="split-at-target-label"
        />
      </Row>
    </>
  );
};
