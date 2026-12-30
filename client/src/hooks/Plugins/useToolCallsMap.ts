import { ToolCallResult } from 'librechat-data-provider';
import { useGetToolCalls } from '~/data-provider';
import { mapToolCalls, logger } from '~/utils';

type ToolCallsMap = {
  [x: string]: ToolCallResult[] | undefined;
};

export default function useToolCallsMap({
  conversationId,
}: {
  conversationId: string;
}): ToolCallsMap | undefined {
  const { data: toolCallsMap = null } = useGetToolCalls(
    { conversationId },
    {
      select: (res) => mapToolCalls(res),
    },
  );

  const result = toolCallsMap ?? undefined;

  logger.log('tools', 'tool calls map:', result);
  return result;
}
