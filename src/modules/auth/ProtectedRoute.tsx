import type { ReactNode } from 'react';

import { useAuth } from '@/modules/auth/context/AuthContext';
import AuthLoadingScreen from '@/modules/auth/AuthLoadingScreen';

type ProtectedRouteProps = {
  children: ReactNode;
};

/** Used by App to wait for the automatic local session before mounting workspace routes. */
export default function ProtectedRoute({ children }: ProtectedRouteProps) {
  const { user, isLoading, error, retry } = useAuth();

  if (isLoading) {
    return <AuthLoadingScreen />;
  }

  if (!user) {
    return <div className="grid min-h-screen place-items-center bg-background text-foreground"><div role="alert" className="space-y-3 text-center"><p>{error || '无法连接本地服务'}</p><button className="rounded bg-primary px-4 py-2 text-primary-foreground" onClick={() => void retry()}>重试</button></div></div>;
  }

  return <>{children}</>;
}
