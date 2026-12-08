import React from 'react';
import { AuthProvider, useAuth } from './firebase/context';
import { AdminLayout } from './components/layout/AdminLayout';
import { UserPortalPage } from './pages/UserPortalPage';
import { LoginPage } from './pages/LoginPage';
import { ErrorBoundary } from './components/common/ErrorBoundary';

const AppContent: React.FC = () => {
  const {
    currentCuenta,
    loading,
    isAdmin,
    isUsuario,
    isAdminPreviewMode,
    authError,
    clearAuthError,
  } = useAuth();

  if (loading) {
    return (
      <div className="flex min-h-screen items-center justify-center bg-slate-950 text-white">
        <div className="text-center space-y-3">
          <div className="mx-auto h-9 w-9 animate-spin rounded-full border-3 border-slate-700 border-t-blue-500" />
          <p className="text-xs font-semibold text-slate-400">Cargando Portal U.G....</p>
        </div>
      </div>
    );
  }

  if (!currentCuenta) {
    return <LoginPage />;
  }

  // Primer acceso obligatorio para usuarios ordinarios hasta definir su contraseña personal
  if (currentCuenta.rol !== 'ADMIN' && currentCuenta.requiereCambioCredenciales !== false) {
    return <LoginPage />;
  }

  const quotaBanner = authError ? (
    <div className="bg-amber-950/90 border-b border-amber-700/60 px-4 py-2 text-xs text-amber-100 flex items-center justify-between gap-3">
      <span>{authError}</span>
      <button
        type="button"
        onClick={clearAuthError}
        className="shrink-0 rounded px-2 py-0.5 text-[11px] font-semibold bg-amber-800/70 hover:bg-amber-700 text-amber-50"
      >
        Cerrar
      </button>
    </div>
  ) : null;

  if (isAdmin && !isAdminPreviewMode) {
    return (
      <>
        {quotaBanner}
        <AdminLayout />
      </>
    );
  }

  if (isUsuario || isAdminPreviewMode || currentCuenta.rol !== 'ADMIN') {
    return (
      <>
        {quotaBanner}
        <UserPortalPage />
      </>
    );
  }

  return <LoginPage />;
};

export default function App() {
  return (
    <ErrorBoundary>
      <AuthProvider>
        <AppContent />
      </AuthProvider>
    </ErrorBoundary>
  );
}
