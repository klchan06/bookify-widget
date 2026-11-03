import { useAuthStore } from '../store/authStore';

export function useAuth() {
  return useAuthStore();
}

/** Eigenaar of admin: ziet de hele salon. Een medewerker ziet alleen zichzelf. */
export function useIsManager(): boolean {
  const role = useAuthStore((s) => s.user?.role);
  return role === 'owner' || role === 'admin';
}
