import type { RefObject } from 'react';
import MCPServerDialog from '~/components/SidePanel/MCPBuilder/MCPServerDialog';

interface Props {
  triggerRef: RefObject<HTMLButtonElement>;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

export default function AddMcpServerDialog({ open, onOpenChange, triggerRef }: Props) {
  return <MCPServerDialog triggerRef={triggerRef} open={open} onOpenChange={onOpenChange} />;
}
