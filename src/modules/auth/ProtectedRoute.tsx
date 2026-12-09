import type { ReactNode } from 'react';

import AuthLoadingScreen from '@/modules/auth/AuthLoadingScreen';
import { useAuth } from '@/modules/auth/context/AuthContext';
import LanTokenLoginScreen from '@/modules/auth/LanTokenLoginScreen';

type ProtectedRouteProps = {
  children: ReactNode;
};

/** Used by App to wait for the automatic local session or LAN node-token login before mounting workspace routes. */
export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const { user, isLoading, requiresTokenLogin, error, retry } = useAuth();

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (!user) {
    if (requiresTokenLogin) {
      return <LanTokenLoginScreen />;
    }
    return (
      <div className="grid min-h-screen place-items-center bg-background text-foreground">
        <div role="alert" className="space-y-3 text-center">
          <p>{error || '无法连接本地服务'}</p>
          <button className="rounded bg-primary px-4 py-2 text-primary-foreground" onClick={() => void retry()}>
            重试
          </button>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
