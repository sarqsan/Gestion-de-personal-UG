import React, { useState, useEffect } from 'react';
import { useAuth } from '../firebase/context';
import { actualizarCredencialesUsuario } from '../services/cuentasService';
import { normalizarApellidoParaLogin, getRolSuffixParaLogin } from '../utils/credencialesHelper';
import {
  User,
  Lock,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  Sparkles,
  KeyRound,
  Eye,
  EyeOff,
  ShieldCheck,
  LogOut,
} from 'lucide-react';

interface LoginPageProps {
  onLoginComplete?: () => void;
}

export const LoginPage: React.FC<LoginPageProps> = ({ onLoginComplete }) => {
  const {
    currentCuenta,
    currentPersona,
    authError,
    clearAuthError,
    loginWithGoogle,
    loginWithCredentials,
    refreshUserData,
    logout,
  } = useAuth();

  const [identificador, setIdentificador] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [googleLoading, setGoogleLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Paso 2: Cambio obligatorio de contraseña en primer acceso (usuario+rol bloqueado como solo lectura)
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [guardandoNuevasCreds, setGuardandoNuevasCreds] = useState(false);

  const requiereCambioPrimerAcceso = Boolean(
    currentCuenta &&
      currentCuenta.rol !== 'ADMIN' &&
      currentCuenta.requiereCambioCredenciales !== false
  );

  const lockedUsername = React.useMemo(() => {
    if (currentCuenta?.username) return currentCuenta.username.toLowerCase();
    if (currentPersona) {
      const ap = normalizarApellidoParaLogin(currentPersona.nombre);
      const rol = getRolSuffixParaLogin(currentPersona.empleo);
      return `${ap}${rol}`;
    }
    return identificador.trim().toLowerCase();
  }, [currentCuenta, currentPersona, identificador]);

  useEffect(() => {
    // Soporte informativo de enlace con parámetro ?user= (sin consultar ni exponer fichas de personas sin autenticar)
    if (typeof window === 'undefined') return;
    const hash = window.location.hash || '';
    const search = window.location.search || '';
    let queryStr = '';
    if (hash.includes('?')) {
      queryStr = hash.substring(hash.indexOf('?'));
    } else if (search) {
      queryStr = search;
    } else if (hash.startsWith('#') && hash.includes('=')) {
      queryStr = '?' + hash.substring(1);
    }

    const params = new URLSearchParams(queryStr);
    const userParam = params.get('user') || params.get('usuario') || params.get('u');
    if (userParam) {
      setIdentificador(userParam);
      setPassword(userParam);
    }
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identificador.trim() || !password.trim()) {
      setError('Por favor introduce tu usuario+rol (o correo de administrador) y contraseña.');
      return;
    }

    setLoading(true);
    setError(null);
    clearAuthError();

    try {
      const res = await loginWithCredentials(identificador, password);
      if (!res.success || !res.cuenta) {
        setError(res.message || 'Credenciales inválidas.');
        return;
      }

      if (res.cuenta.rol === 'ADMIN' || res.cuenta.requiereCambioCredenciales === false) {
        if (typeof window !== 'undefined') window.location.hash = '';
        if (onLoginComplete) onLoginComplete();
      }
    } catch (err: any) {
      setError(err?.message || 'Error al iniciar sesión.');
    } finally {
      setLoading(false);
    }
  };

  const handleGoogleLogin = async () => {
    setGoogleLoading(true);
    setError(null);
    clearAuthError();
    try {
      const res = await loginWithGoogle();
      if (!res.success && res.message) {
        setError(res.message);
      } else if (res.success && onLoginComplete) {
        onLoginComplete();
      }
    } finally {
      setGoogleLoading(false);
    }
  };

  const handleGuardarNuevasCredenciales = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nuevaPassword.trim()) {
      setError('Debes definir una contraseña personal.');
      return;
    }

    if (nuevaPassword.trim().length < 6) {
      setError('La contraseña personal debe tener al menos 6 caracteres.');
      return;
    }

    if (nuevaPassword.trim().toLowerCase() === lockedUsername.toLowerCase()) {
      setError('Para proteger tu cuenta, la nueva contraseña debe ser distinta a tu usuario inicial.');
      return;
    }

    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden. Por favor verifícalas.');
      return;
    }

    if (!currentCuenta) return;

    setGuardandoNuevasCreds(true);
    setError(null);

    try {
      await actualizarCredencialesUsuario(currentCuenta.uid, lockedUsername, nuevaPassword);
      await refreshUserData();
      if (typeof window !== 'undefined') window.location.hash = '';
      if (onLoginComplete) onLoginComplete();
    } catch (err: any) {
      setError(err?.message || 'Error al guardar tu nueva contraseña.');
    } finally {
      setGuardandoNuevasCreds(false);
    }
  };

  const visibleError = error || authError;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-center items-center p-4 relative overflow-hidden">
      <div className="absolute -top-40 -left-40 w-96 h-96 bg-blue-600/15 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-40 -right-40 w-96 h-96 bg-indigo-600/15 rounded-full blur-3xl pointer-events-none" />

      <div className="w-full max-w-md z-10 space-y-6">
        <div className="text-center space-y-2">
          <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-500 flex items-center justify-center shadow-lg shadow-blue-500/25 text-white font-black text-2xl border border-blue-400/30">
            UG
          </div>
          <h1 className="text-2xl font-black tracking-tight text-white">
            Portal de Personal (UG)
          </h1>
          <p className="text-xs text-slate-400">
            Acceso a Cuadrantes, Servicios de Guardia (24h) e Imaginarias
          </p>
        </div>

        <div className="bg-slate-900/90 backdrop-blur-md rounded-3xl border border-slate-800 shadow-2xl p-6 sm:p-8 space-y-5">
          {requiereCambioPrimerAcceso ? (
            /* PASO 2: DEFINICIÓN OBLIGATORIA DE CONTRASEÑA PERSONAL (SIN EDITAR PERFIL NI USUARIO) */
            <form onSubmit={handleGuardarNuevasCredenciales} className="space-y-4">
              <div className="flex items-center gap-2.5 p-3 bg-amber-500/15 border border-amber-500/30 rounded-2xl text-amber-300 text-xs">
                <Sparkles className="w-5 h-5 shrink-0 text-amber-400" />
                <div>
                  <p className="font-bold text-amber-200">Primer Acceso Detectado</p>
                  <p className="text-[11px] opacity-90 leading-tight">
                    Define tu contraseña personal (mínimo 6 caracteres) antes de acceder a tu cuadrante. Tu identificador de acceso es fijo.
                  </p>
                </div>
              </div>

              {currentPersona && (
                <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800 flex items-center justify-between">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">Titular:</span>
                    <p className="text-xs font-bold text-white">{currentPersona.nombre}</p>
                  </div>
                  <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-blue-500/20 text-blue-300">
                    {currentPersona.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2'}
                  </span>
                </div>
              )}

              {visibleError && (
                <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl text-rose-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{visibleError}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">
                  Identificador Asignado (No editable):
                </label>
                <div className="relative">
                  <User className="absolute left-3.5 top-3 w-4 h-4 text-slate-500" />
                  <input
                    type="text"
                    readOnly
                    disabled
                    value={lockedUsername}
                    className="w-full bg-slate-950/50 border border-slate-800 rounded-xl py-2.5 pl-10 pr-3 text-xs text-slate-400 font-mono cursor-not-allowed"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">
                  Nueva Contraseña Privada:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    type={showNewPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    value={nuevaPassword}
                    onChange={(e) => setNuevaPassword(e.target.value)}
                    placeholder="Mínimo 6 caracteres"
                    className="w-full bg-slate-950/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword(!showNewPassword)}
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-white p-1 cursor-pointer"
                  >
                    {showNewPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">
                  Confirmar Nueva Contraseña:
                </label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    type={showNewPassword ? 'text' : 'password'}
                    required
                    minLength={6}
                    value={confirmPassword}
                    onChange={(e) => setConfirmPassword(e.target.value)}
                    placeholder="Repite la contraseña"
                    className="w-full bg-slate-950/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-3 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={guardandoNuevasCreds}
                className="w-full py-3 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-emerald-600/30 flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
              >
                {guardandoNuevasCreds ? (
                  <span>Guardando contraseña...</span>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Guardar Contraseña y Ver Mi Cuadrante</span>
                  </>
                )}
              </button>

              <button
                type="button"
                onClick={() => logout()}
                className="w-full py-2 text-[11px] font-semibold text-slate-400 hover:text-white flex items-center justify-center gap-1.5 cursor-pointer"
              >
                <LogOut className="w-3.5 h-3.5" />
                <span>Cancelar y volver al inicio</span>
              </button>
            </form>
          ) : (
            /* PASO 1: LOGIN CON FIREBASE AUTH REAL */
            <div className="space-y-4">
              <form onSubmit={handleLogin} className="space-y-4">
                {visibleError && (
                  <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl text-rose-300 text-xs flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                    <span>{visibleError}</span>
                  </div>
                )}

                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1.5">
                    Usuario + Rol (o Correo Admin):
                  </label>
                  <div className="relative">
                    <User className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                    <input
                      id="input-login-username"
                      type="text"
                      required
                      value={identificador}
                      onChange={(e) => setIdentificador(e.target.value)}
                      placeholder="Ej: sanchezrol1 o correo@gmail.com"
                      className="w-full bg-slate-950/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-3 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-300 mb-1.5">
                    Contraseña:
                  </label>
                  <div className="relative">
                    <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                    <input
                      id="input-login-password"
                      type={showPassword ? 'text' : 'password'}
                      required
                      value={password}
                      onChange={(e) => setPassword(e.target.value)}
                      placeholder="Contraseña inicial o personal"
                      className="w-full bg-slate-950/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                    />
                    <button
                      type="button"
                      onClick={() => setShowPassword(!showPassword)}
                      className="absolute right-3 top-2.5 text-slate-400 hover:text-white p-1 cursor-pointer"
                      aria-label="Ver contraseña"
                    >
                      {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                    </button>
                  </div>
                </div>

                <div className="p-3 bg-slate-950/70 border border-slate-800 rounded-xl text-[11px] text-slate-300 leading-relaxed">
                  <p className="font-bold text-slate-200 flex items-center gap-1.5 mb-0.5">
                    <KeyRound className="w-3.5 h-3.5 text-amber-400 shrink-0" />
                    ¿Es tu primer acceso?
                  </p>
                  Introduce tu <strong>apellido + rol</strong> en minúsculas y sin espacios ni tildes tanto en usuario como en contraseña (ej:{' '}
                  <code className="bg-slate-800 px-1 py-0.5 rounded text-amber-300 font-mono">sanchezrol1</code>
                  ). Al entrar definirás tu contraseña personal.
                </div>

                <button
                  id="btn-login-submit"
                  type="submit"
                  disabled={loading || googleLoading}
                  className="w-full py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-blue-600/30 flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
                >
                  {loading ? (
                    <span>Verificando acceso...</span>
                  ) : (
                    <>
                      <span>Acceder al Portal</span>
                      <ArrowRight className="w-4 h-4" />
                    </>
                  )}
                </button>
              </form>

              <div className="pt-3 border-t border-slate-800 space-y-2">
                <p className="text-[11px] text-slate-400 text-center">
                  ¿Eres Administrador? No uses los campos superiores; entra directamente con tu cuenta de Google autorizada.
                </p>
                <button
                  id="btn-login-google-admin"
                  type="button"
                  onClick={handleGoogleLogin}
                  disabled={loading || googleLoading}
                  className="w-full py-2.5 px-4 bg-slate-950/70 hover:bg-slate-800 border border-slate-700 rounded-xl text-xs font-bold text-slate-200 flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
                >
                  <ShieldCheck className="w-4 h-4 text-blue-400" />
                  <span>{googleLoading ? 'Conectando con Google...' : 'Acceso Administración (Google)'}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
