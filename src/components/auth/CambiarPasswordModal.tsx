import React, { useState, useEffect } from 'react';
import { KeyRound, Lock, CheckCircle2, AlertCircle, X, Eye, EyeOff, Info } from 'lucide-react';
import { useAuth } from '../../firebase/context';
import { auth } from '../../firebase/config';
import { actualizarCredencialesUsuario } from '../../services/cuentasService';
import { formatUsuarioUG } from '../../utils/ugNomenclatura';

interface CambiarPasswordModalProps {
  isOpen: boolean;
  onClose: () => void;
}

/**
 * Permite tanto a Administradores como a Usuarios ordinarios cambiar
 * su propia contraseña de acceso en Firebase Authentication.
 * Bloqueado cuando un Administrador está usando el modo "Ver como usuario".
 */
export const CambiarPasswordModal: React.FC<CambiarPasswordModalProps> = ({ isOpen, onClose }) => {
  const { currentCuenta, currentPersona, rol, isAdminPreviewMode, refreshUserData } = useAuth();

  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [currentPassword, setCurrentPassword] = useState('');
  const [needsReauth, setNeedsReauth] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  useEffect(() => {
    if (isOpen) {
      setNuevaPassword('');
      setConfirmPassword('');
      setCurrentPassword('');
      setNeedsReauth(false);
      setShowPassword(false);
      setError(null);
      setSuccess(false);
    }
  }, [isOpen]);

  if (!isOpen || !currentCuenta || isAdminPreviewMode) return null;

  const isAdminAccount = rol === 'ADMIN';
  const loginEmail = auth.currentUser?.email || currentCuenta.email || '';
  const hasPasswordProvider = (auth.currentUser?.providerData || []).some(
    (p) => p.providerId === 'password'
  );
  const displayTitular =
    !isAdminAccount && currentPersona ? formatUsuarioUG(currentPersona) : currentCuenta.nombre;
  const userLoginHandle = currentCuenta.username || loginEmail;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const passTrim = nuevaPassword.trim();
    if (!passTrim) {
      setError('Introduce la nueva contraseña');
      return;
    }

    if (passTrim.length < 6) {
      setError('La contraseña debe tener un mínimo de 6 caracteres.');
      return;
    }

    if (
      !isAdminAccount &&
      currentCuenta.username &&
      passTrim.toLowerCase() === currentCuenta.username.trim().toLowerCase()
    ) {
      setError('La nueva contraseña debe ser distinta a tu identificador inicial.');
      return;
    }

    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }

    if (needsReauth && !currentPassword.trim()) {
      setError('Introduce tu contraseña actual para confirmar tu identidad.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const fixedUsername = currentCuenta.username || currentCuenta.uid;
      await actualizarCredencialesUsuario(
        currentCuenta.uid,
        fixedUsername,
        nuevaPassword,
        currentPassword || undefined
      );
      await refreshUserData().catch(() => {});
      setSuccess(true);
      setNeedsReauth(false);
      setCurrentPassword('');
      setNuevaPassword('');
      setConfirmPassword('');
      setTimeout(() => {
        setSuccess(false);
        onClose();
      }, 1800);
    } catch (err: any) {
      const code = err?.code || '';
      const msg = err?.message || '';
      if (code === 'auth/requires-recent-login' || msg.includes('requires-recent-login')) {
        if (hasPasswordProvider) {
          setNeedsReauth(true);
          setError('Para verificar tu identidad, introduce tu contraseña actual para guardar la nueva clave.');
        } else {
          setError('Para vincular una contraseña a tu cuenta, vuelve a iniciar sesión e inténtalo de nuevo.');
        }
      } else if (code === 'auth/wrong-password' || code === 'auth/invalid-credential') {
        setError('La contraseña actual introducida no es correcta.');
      } else if (code === 'auth/popup-blocked' || code === 'auth/popup-closed-by-user') {
        setError('No se completó la verificación. Permite las ventanas emergentes o vuelve a iniciar sesión e inténtalo de nuevo.');
      } else {
        setError(msg || 'Error al guardar la nueva contraseña.');
      }
    } finally {
      setLoading(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/70 backdrop-blur-xs p-4">
      <div className="bg-white dark:bg-slate-900 rounded-2xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-md w-full overflow-hidden flex flex-col">
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-blue-500/20 text-blue-400 rounded-lg">
              <KeyRound className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold">Cambiar Contraseña</h3>
              <p className="text-xs text-slate-300">
                {isAdminAccount ? 'Protección de Administrador' : 'Acceso Personal al Portal'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="p-6 space-y-4">
          {success ? (
            <div className="p-4 bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 rounded-xl text-center space-y-2">
              <CheckCircle2 className="w-8 h-8 text-emerald-600 mx-auto" />
              <p className="text-xs font-bold text-emerald-800 dark:text-emerald-300">
                ¡Contraseña actualizada correctamente!
              </p>
            </div>
          ) : (
            <>
              {error && (
                <div className="p-3 bg-rose-50 dark:bg-rose-950/40 border border-rose-200 dark:border-rose-800 rounded-xl text-rose-700 dark:text-rose-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div className="p-3 bg-slate-50 dark:bg-slate-800/60 rounded-xl border border-slate-200 dark:border-slate-700 text-xs text-slate-600 dark:text-slate-300 space-y-1">
                <p className="text-[10px] uppercase font-bold text-slate-400">Cuenta activa:</p>
                <p className="font-bold text-slate-900 dark:text-white">{displayTitular}</p>
                {isAdminAccount ? (
                  <>
                    <p className="text-[11px] text-slate-700 dark:text-slate-200">
                      Correo de acceso (Login):{' '}
                      <span className="font-mono font-bold text-blue-700 dark:text-blue-400">
                        {loginEmail}
                      </span>
                    </p>
                    {currentCuenta.username && currentCuenta.username !== loginEmail && (
                      <p className="text-[10px] text-slate-400">
                        Alias interno: <span className="font-mono">{currentCuenta.username}</span> (para iniciar sesión con contraseña debes escribir el correo completo arriba indicado).
                      </p>
                    )}
                  </>
                ) : (
                  <>
                    <p className="text-[11px] text-slate-700 dark:text-slate-200">
                      Usuario de acceso:{' '}
                      <span className="font-mono font-bold text-blue-700 dark:text-blue-400">
                        {userLoginHandle}
                      </span>
                    </p>
                    <p className="text-[10px] text-slate-400">
                      La nueva contraseña debe tener al menos 6 caracteres y ser distinta a tu identificador inicial.
                    </p>
                  </>
                )}
              </div>

              {isAdminAccount && !hasPasswordProvider && loginEmail && (
                <div className="p-3 bg-blue-50 dark:bg-blue-950/40 border border-blue-200 dark:border-blue-800 rounded-xl text-blue-800 dark:text-blue-200 text-[11px] flex items-start gap-2 leading-relaxed">
                  <Info className="w-4 h-4 shrink-0 mt-0.5 text-blue-600 dark:text-blue-400" />
                  <span>
                    Al guardar se vinculará esta contraseña a <strong>{loginEmail}</strong>. Cuando salgas, introduce ese correo completo y tu nueva contraseña en el acceso del portal.
                  </span>
                </div>
              )}

              {needsReauth && (
                <div>
                  <label className="block text-xs font-bold text-amber-700 dark:text-amber-300 mb-1">
                    Contraseña Actual (Verificación requerida):
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3 top-2.5 w-4 h-4 text-amber-500" />
                    <input
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={currentPassword}
                      onChange={(e) => setCurrentPassword(e.target.value)}
                      placeholder="Introduce tu contraseña actual"
                      className="w-full text-xs font-medium text-slate-900 dark:text-white bg-amber-50/70 dark:bg-amber-950/30 border border-amber-300 dark:border-amber-700 rounded-xl py-2 pl-9 pr-3 focus:outline-none focus:border-amber-500"
                    />
                  </div>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Nueva Contraseña:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    value={nuevaPassword}
                    onChange={(e) => setNuevaPassword(e.target.value)}
                    placeholder="Mínimo 6 caracteres"
                    className="w-full text-xs font-medium text-slate-900 dark:text-white bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl py-2 pl-9 pr-10 focus:outline-none focus:border-blue-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-2 text-slate-400 hover:text-slate-600 dark:hover:text-white p-1 cursor-pointer"
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                  Confirmar Nueva Contraseña:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repite la nueva contraseña"
                    className="w-full text-xs font-medium text-slate-900 dark:text-white bg-slate-50 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 rounded-xl py-2 pl-9 pr-3 focus:outline-none focus:border-blue-500"
                  />
                </div>
              </div>

              <div className="pt-2 flex items-center gap-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="flex-1 py-2.5 bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-300 text-xs font-bold rounded-xl transition cursor-pointer"
                >
                  Cancelar
                </button>
                <button
                  type="submit"
                  disabled={loading}
                  className="flex-1 py-2.5 bg-blue-600 hover:bg-blue-700 text-white text-xs font-bold rounded-xl shadow-md transition disabled:opacity-50 cursor-pointer"
                >
                  {loading ? 'Guardando...' : 'Guardar Contraseña'}
                </button>
              </div>
            </>
          )}
        </form>
      </div>
    </div>
  );
};
