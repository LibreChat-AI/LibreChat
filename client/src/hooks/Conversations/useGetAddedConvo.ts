import useGetConversation from './useGetConversation';

/**
 * Hook that provides lazy access to addedConvo without subscribing to changes.
 * Use this to avoid unnecessary re-renders when addedConvo changes.
 */
export default function useGetAddedConvo() {
  return useGetConversation(1);
}
