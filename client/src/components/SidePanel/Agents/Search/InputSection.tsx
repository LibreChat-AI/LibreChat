import { ChevronDown } from 'lucide-react';
import * as Menu from '@ariakit/react/menu';
import { Input, Label, SecretInput, DropdownPopup } from '@librechat/client';
import type { UseFormRegister } from 'react-hook-form';
import type { SearchApiKeyFormData } from '~/hooks/Plugins/useAuthSearchTool';
import type { TranslationKeys } from '~/hooks/useLocalize';
import type { MenuItemProps } from '~/common';
import { Field } from '../Builder/Row';
import { useLocalize } from '~/hooks';
import Group from '../Builder/Group';

const KEY_LABELS: Record<'text' | 'password', TranslationKeys> = {
  password: 'com_ui_api_key',
  text: 'com_ui_api_url',
};

interface InputConfig {
  placeholder: string;
  type?: 'text' | 'password';
  link?: {
    url: string;
    text: string;
  };
}

interface DropdownOption {
  key: string;
  label: string;
  inputs?: Record<string, InputConfig>;
}

interface InputSectionProps {
  title: string;
  selectedKey: string;
  onSelectionChange: (key: string) => void;
  dropdownOptions: DropdownOption[];
  showDropdown: boolean;
  register: UseFormRegister<SearchApiKeyFormData>;
  dropdownOpen: boolean;
  setDropdownOpen: (open: boolean) => void;
  dropdownKey: string;
  /** `rows` sets the section as a builder group: the choice and each key beside its label. */
  layout?: 'stack' | 'rows';
}

export default function InputSection({
  title,
  selectedKey,
  onSelectionChange,
  dropdownOptions,
  showDropdown,
  register,
  dropdownOpen,
  setDropdownOpen,
  dropdownKey,
  layout = 'stack',
}: InputSectionProps) {
  const localize = useLocalize();
  const selectedOption = dropdownOptions.find((opt) => opt.key === selectedKey);
  const dropdownItems: MenuItemProps[] = dropdownOptions.map((option) => ({
    label: option.label,
    onClick: () => onSelectionChange(option.key),
  }));

  const picker = showDropdown ? (
    <DropdownPopup
      menuId={`${dropdownKey}-dropdown`}
      items={dropdownItems}
      isOpen={dropdownOpen}
      setIsOpen={setDropdownOpen}
      trigger={
        <Menu.MenuButton
          onClick={() => setDropdownOpen(!dropdownOpen)}
          className="border-border-control text-text-primary hover:bg-surface-hover flex h-9 w-full items-center justify-between rounded-lg border px-3 text-sm"
        >
          {selectedOption?.label}
          <ChevronDown className="ms-1 size-4" aria-hidden="true" />
        </Menu.MenuButton>
      }
    />
  ) : (
    <span className="text-text-secondary text-sm">{selectedOption?.label}</span>
  );

  if (layout === 'rows') {
    return (
      <Group title={title}>
        <Field label={localize('com_ui_provider')}>{picker}</Field>
        {selectedOption?.inputs &&
          Object.entries(selectedOption.inputs).map(([name, config]) => {
            const id = `${dropdownKey}-${name}`;
            return (
              <div key={name} className="flex flex-col gap-1">
                <Field htmlFor={id} label={localize(KEY_LABELS[config.type ?? 'text'])}>
                  {config.type === 'password' ? (
                    <SecretInput
                      id={id}
                      placeholder={config.placeholder}
                      autoComplete="one-time-code"
                      data-lpignore="true"
                      data-1p-ignore="true"
                      controlsOnHover
                      {...register(name as keyof SearchApiKeyFormData)}
                    />
                  ) : (
                    <Input
                      id={id}
                      type="text"
                      placeholder={config.placeholder}
                      autoComplete="off"
                      {...register(name as keyof SearchApiKeyFormData)}
                    />
                  )}
                </Field>
                {config.link && (
                  <a
                    href={config.link.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-link hover:text-link-hover w-fit text-xs underline @xs:ms-auto"
                  >
                    {config.link.text}
                  </a>
                )}
              </div>
            );
          })}
      </Group>
    );
  }

  return (
    <div className="mb-6">
      <div className="mb-2 flex items-center justify-between">
        <Label className="w-fit text-base font-medium">{title}</Label>
        {showDropdown ? (
          <DropdownPopup
            menuId={`${dropdownKey}-dropdown`}
            items={dropdownItems}
            isOpen={dropdownOpen}
            setIsOpen={setDropdownOpen}
            trigger={
              <Menu.MenuButton
                onClick={() => setDropdownOpen(!dropdownOpen)}
                className="border-border-light text-text-secondary flex items-center rounded-md border px-3 py-1 text-sm"
              >
                {selectedOption?.label}
                <ChevronDown className="ms-1 h-4 w-4" />
              </Menu.MenuButton>
            }
          />
        ) : (
          <div className="text-text-secondary text-sm">{selectedOption?.label}</div>
        )}
      </div>
      {selectedOption?.inputs &&
        Object.entries(selectedOption.inputs).map(([name, config]) => (
          <div key={name}>
            <div className="relative">
              {config.type === 'password' ? (
                <SecretInput
                  placeholder={config.placeholder}
                  autoComplete="one-time-code"
                  data-lpignore="true"
                  data-1p-ignore="true"
                  controlsOnHover
                  className="mb-2"
                  {...register(name as keyof SearchApiKeyFormData)}
                />
              ) : (
                <Input
                  type="text"
                  placeholder={config.placeholder}
                  autoComplete="off"
                  className="mb-2"
                  {...register(name as keyof SearchApiKeyFormData)}
                />
              )}
            </div>
            {config.link && (
              <div className="text-text-secondary mt-1 text-xs">
                <a
                  href={config.link.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-link hover:text-link-hover underline"
                >
                  {config.link.text}
                </a>
              </div>
            )}
          </div>
        ))}
    </div>
  );
}

export type { InputConfig, DropdownOption };
