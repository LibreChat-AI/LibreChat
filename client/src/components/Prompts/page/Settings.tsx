import { useId, useMemo } from 'react';
import { ControlCombobox, Input } from '@librechat/client';
import { Controller, useFormContext } from 'react-hook-form';
import type { ReactNode } from 'react';
import type { PromptValues } from './values';
import { RowHead, Rows, Section } from '~/components/Workspace/Page/Section';
import { COMMAND_MAX_LENGTH, normalizeCommand } from './values';
import { useCategories, useLocalize } from '~/hooks';

function Stack({ children }: { children: ReactNode }) {
  return <div className="flex flex-col">{children}</div>;
}

/** How the prompt is filed and reached from the chat box. Each row is a title, an info
 *  button for what it does, and one control, so none of them changes height with its value. */
export default function Settings({
  readOnly,
  portal = true,
  bare = false,
  divided = true,
  action,
}: {
  readOnly: boolean;
  /** Just the rows, for a form that places them under its own fields. */
  bare?: boolean;
  /** Whether a hairline separates the rows; a dialog stacks them plain. */
  divided?: boolean;
  /** Sits at the end of the heading, the top of the column beside the history pane. */
  action?: ReactNode;
  /** A dialog locks pointer events outside itself, so its menus stay inside it. */
  portal?: boolean;
}) {
  const localize = useLocalize();
  const commandId = useId();
  const { control } = useFormContext<PromptValues>();
  const { categories } = useCategories({ hasAccess: true });

  const items = useMemo(() => {
    const filed = categories.filter((category) => category.value !== '');
    return [{ label: localize('com_ui_none'), value: '' }, ...filed];
  }, [categories, localize]);

  const Wrapper = divided ? Rows : Stack;
  const rows = (
    <Wrapper>
      <Controller
        name="category"
        control={control}
        render={({ field }) => (
          <RowHead
            label={localize('com_ui_category')}
            info={localize('com_ui_prompt_category_info')}
            inline={bare}
          >
            <div className="w-44 shrink-0 sm:w-52">
              <ControlCombobox
                selectId="prompt-category"
                selectedValue={field.value}
                displayValue={items.find((item) => item.value === field.value)?.label}
                setValue={(value: string) => {
                  field.onChange(value);
                }}
                items={items}
                variant="field"
                portal={portal}
                /* Inside a dialog the list opens over a surface its light edge matches, so it takes
                   a stronger one there. */
                popoverEdge={portal ? 'light' : 'medium'}
                disabled={readOnly}
                ariaLabel={localize('com_ui_category')}
                searchPlaceholder={localize('com_ui_search')}
                isCollapsed={false}
                showCarat={true}
              />
            </div>
          </RowHead>
        )}
      />
      <Controller
        name="command"
        control={control}
        render={({ field }) =>
          readOnly && field.value === '' ? (
            <></>
          ) : (
            <RowHead
              id={commandId}
              label={localize('com_ui_command')}
              info={localize('com_ui_prompt_command_info')}
              inline={bare}
            >
              <div className="w-44 shrink-0 sm:w-52">
                <Input
                  {...field}
                  type="text"
                  autoComplete="off"
                  spellCheck={false}
                  maxLength={COMMAND_MAX_LENGTH}
                  readOnly={readOnly}
                  placeholder={localize('com_ui_prompt_command_placeholder')}
                  aria-labelledby={commandId}
                  onChange={(event) => field.onChange(normalizeCommand(event.target.value))}
                />
              </div>
            </RowHead>
          )
        }
      />
    </Wrapper>
  );
  if (bare) {
    return rows;
  }
  return (
    <Section title={localize('com_nav_settings')} action={action}>
      {rows}
    </Section>
  );
}
