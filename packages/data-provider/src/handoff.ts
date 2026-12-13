import { z } from 'zod';

export const handoffId = z.string().uuid();
export const handoffProposalSchema = z.object({
  id: handoffId,
  messages: z.array(
    z.object({
      messageId: handoffId,
      sender: z.string().optional(),
      isCreatedByUser: z.boolean(),
      text: z.string(),
      parts: z.array(z.string()),
    }),
  ),
});
export const handoffConfirmationSchema = z.union([
  z.object({ status: z.literal('started'), conversationId: handoffId }),
  z.object({ copied: handoffId }),
]);
export const handoffReceiptSchema = z.union([
  z.object({ status: z.literal('pending') }),
  z.object({ status: z.enum(['copied', 'settled']), conversationId: handoffId }),
]);
export type HandoffProposal = z.infer<typeof handoffProposalSchema>;
export type HandoffDraft = {
  conversationId: string;
  anchor: string;
  lineage: string[];
  targetAgent: string;
  input: string;
};
