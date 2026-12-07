import React from 'react';
import { AuthProvider, useAuth } from './firebase/context';
import { AdminLayout } from './components/layout/AdminLayout';
import { UserPortalPage } from './pages/UserPortalPage';
import { LoginPage } from './pages/LoginPage';
import { ErrorBoundary } from './components/common/ErrorBoundary';

const AppContent: React.FC = () => {
  const { currentCuenta, loading, isAdmin, isUsuario, isAdminPreviewMode } = useAuth();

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

  if (isAdmin && !isAdminPreviewMode) {
    return <AdminLayout />;
  }

  if (isUsuario || isAdminPreviewMode || currentCuenta.rol !== 'ADMIN') {
    return <UserPortalPage />;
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
