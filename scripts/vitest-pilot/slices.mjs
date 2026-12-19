export const slices = {
  frontend: {
    workspace: 'client',
    env: 'development',
    files: [
      'src/utils/json.spec.ts',
      'src/components/Agents/__tests__/CopyLink.spec.tsx',
      'src/hooks/Files/__tests__/useDelayedUploadToast.spec.tsx',
    ],
  },
  backend: {
    workspace: 'packages/api',
    env: 'test',
    files: ['src/utils/quotes.spec.ts', 'src/admin/lease.spec.ts'],
  },
};

export const workers = 2;
