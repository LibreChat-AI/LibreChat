import { useId, useMemo } from 'react';
import { Radio } from '@librechat/client';
import { useFormContext, useWatch } from 'react-hook-form';
import type { MCPServerFormData } from '../hooks/useMCPServerForm';
import { RowHead } from '~/components/Workspace/Page/Section';
import { useLocalize } from '~/hooks';

export default function TransportSection() {
  const localize = useLocalize();
  const labelId = useId();
  const { setValue } = useFormContext<MCPServerFormData>();

  const transportType = useWatch<MCPServerFormData, 'type'>({
    name: 'type',
  });

  const handleTransportChange = (value: string) => {
    setValue('type', value as 'streamable-http' | 'sse', { shouldDirty: true });
  };

  const transportOptions = useMemo(
    () => [
      { value: 'streamable-http', label: localize('com_ui_mcp_type_streamable_http') },
      { value: 'sse', label: localize('com_ui_mcp_type_sse') },
    ],
    [localize],
  );

  return (
    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
      <RowHead
        id={labelId}
        label={localize('com_ui_mcp_transport')}
        info={localize('com_ui_mcp_transport_info')}
      />
      <Radio
        wrap
        buttonClassName="min-w-fit!"
        options={transportOptions}
        value={transportType}
        onChange={handleTransportChange}
        size="sm"
        aria-labelledby={labelId}
      />
    </div>
  );
}
