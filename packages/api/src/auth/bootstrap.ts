import { SystemRoles } from 'librechat-data-provider';

type Lock = <T>(operation: (fence: () => Promise<void>) => Promise<T>) => Promise<T>;

export async function withBootstrapRole<T>(
  {
    role,
    empty,
    count,
    lock,
  }: {
    role?: string;
    empty: boolean;
    count: () => Promise<number>;
    lock: Lock;
  },
  provision: (role: string, fence?: () => Promise<void>) => Promise<T>,
): Promise<T> {
  if (role != null || !empty) {
    return provision(role ?? SystemRoles.USER);
  }

  return lock(async (fence) => {
    const role = (await count()) === 0 ? SystemRoles.ADMIN : SystemRoles.USER;
    return provision(role, fence);
  });
}
