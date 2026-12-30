import type { AutomationItem } from '~/components/Automations/items';
import List from '~/components/SidePanel/Agents/Tools/List';
import Row from '~/components/Automations/Row';

/** What a row has room to say in the narrow column: the name, and under it when it runs or what
 *  is wrong. Everything else about an automation is on its own page. */
const brief = (item: AutomationItem): AutomationItem => ({
  ...item,
  note: item.note ?? item.attention?.label,
  next: undefined,
  subscription: undefined,
});

const keyOf = (item: AutomationItem) => `${item.kind}:${item.id}`;

/** The agent's automations, in the list its tools and skills use. */
export default function Rows({
  items,
  agentId,
  onOpen,
}: {
  items: AutomationItem[];
  agentId?: string;
  onOpen: (item: AutomationItem, trigger: HTMLButtonElement | null) => void;
}) {
  return (
    <List
      items={items}
      getKey={keyOf}
      resetKey={agentId}
      minRows={1}
      /* These two-line rows are slightly taller than tool rows. */
      className="[--agent-row-height:3.25rem]"
      renderItem={(item) => (
        <Row
          as="div"
          item={brief(item)}
          agentName=""
          canWrite={false}
          canDelete={false}
          onOpen={(trigger) => onOpen(item, trigger)}
          onDeleted={() => {}}
          onError={() => {}}
          onActed={() => {}}
        />
      )}
    />
  );
}
