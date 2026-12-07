import React, { useState, useEffect } from 'react';
import { Persona, Cuenta } from '../../types';
import {
  autenticarUsuarioPorCredenciales,
  actualizarCredencialesUsuario,
} from '../../services/cuentasService';
import { normalizarApellidoParaLogin, getRolSuffixParaLogin } from '../../utils/credencialesHelper';
import {
  KeyRound,
  User,
  Lock,
  ArrowRight,
  AlertCircle,
  CheckCircle2,
  Sparkles,
  Eye,
  EyeOff,
} from 'lucide-react';

interface AccesoUsuarioViewProps {
  personas: Persona[];
  cuentas: Cuenta[];
  onLoginSuccess: (persona: Persona, cuenta: Cuenta) => void;
  onGoToAdminLogin: () => void;
}

export const AccesoUsuarioView: React.FC<AccesoUsuarioViewProps> = ({
  personas,
  onLoginSuccess,
  onGoToAdminLogin,
}) => {
  const [identificador, setIdentificador] = useState('');
  const [password, setPassword] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [pasoCambioCredenciales, setPasoCambioCredenciales] = useState(false);
  const [cuentaAutenticada, setCuentaAutenticada] = useState<Cuenta | null>(null);
  const [personaAutenticada, setPersonaAutenticada] = useState<Persona | null>(null);

  const [nuevoUsername, setNuevoUsername] = useState('');
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [showNewPassword, setShowNewPassword] = useState(false);
  const [guardandoNuevasCreds, setGuardandoNuevasCreds] = useState(false);

  useEffect(() => {
    const hash = window.location.hash || '';
    const queryIdx = hash.indexOf('?');
    if (queryIdx !== -1) {
      const search = hash.substring(queryIdx);
      const params = new URLSearchParams(search);
      const userParam = params.get('user');
      if (userParam) {
        setIdentificador(userParam);
        setPassword(userParam);
      }
    }
  }, []);

  const handleLogin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!identificador.trim() || !password.trim()) {
      setError('Por favor introduce tu usuario y contraseña.');
      return;
    }

    setLoading(true);
    setError(null);

    try {
      const res = await autenticarUsuarioPorCredenciales(identificador, password);
      if (!res.success || !res.cuenta) {
        setError(res.error || 'Credenciales inválidas.');
        setLoading(false);
        return;
      }

      const cuenta = res.cuenta;
      const persona = personas.find((p) => p.id === cuenta.personaId) || null;
      if (!persona) {
        setError('No se ha encontrado la ficha de servicio vinculada a esta cuenta.');
        setLoading(false);
        return;
      }

      if (cuenta.requiereCambioCredenciales !== false) {
        const defaultUser =
          cuenta.username ||
          `${normalizarApellidoParaLogin(persona.nombre)}${getRolSuffixParaLogin(persona.empleo)}`;
        setCuentaAutenticada(cuenta);
        setPersonaAutenticada(persona);
        setNuevoUsername(defaultUser);
        setPasoCambioCredenciales(true);
        setLoading(false);
        return;
      }

      onLoginSuccess(persona, cuenta);
    } catch (err: any) {
      setError(err.message || 'Error al iniciar sesión.');
      setLoading(false);
    }
  };

  const handleGuardarNuevasCredenciales = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!nuevaPassword.trim()) {
      setError('Debes ingresar una contraseña personal.');
      return;
    }

    if (nuevaPassword.trim().length < 6) {
      setError('La contraseña debe tener al menos 6 caracteres.');
      return;
    }

    if (nuevaPassword.trim().toLowerCase() === nuevoUsername.trim().toLowerCase()) {
      setError('La nueva contraseña debe ser distinta al identificador inicial.');
      return;
    }

    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden. Por favor verifícalas.');
      return;
    }

    if (!cuentaAutenticada || !personaAutenticada) return;

    setGuardandoNuevasCreds(true);
    setError(null);

    try {
      await actualizarCredencialesUsuario(
        cuentaAutenticada.uid,
        nuevoUsername,
        nuevaPassword
      );

      const cuentaActualizada: Cuenta = {
        ...cuentaAutenticada,
        requiereCambioCredenciales: false,
      };

      onLoginSuccess(personaAutenticada, cuentaActualizada);
    } catch (err: any) {
      setError(err.message || 'Error al actualizar credenciales.');
      setGuardandoNuevasCreds(false);
    }
  };

  return (
    <div className="min-h-screen bg-slate-900 text-slate-100 flex flex-col justify-center items-center p-4 relative overflow-hidden">
      <div className="absolute -top-40 -left-40 w-96 h-96 bg-blue-600/15 rounded-full blur-3xl pointer-events-none" />
      <div className="absolute -bottom-40 -right-40 w-96 h-96 bg-emerald-600/15 rounded-full blur-3xl pointer-events-none" />

      <div className="w-full max-w-md z-10 space-y-6">
        <div className="text-center space-y-2">
          <div className="mx-auto w-16 h-16 rounded-2xl bg-gradient-to-tr from-blue-600 to-indigo-500 flex items-center justify-center shadow-lg shadow-blue-500/20 text-white font-black text-2xl border border-blue-400/30">
            UG
          </div>
          <h1 className="text-2xl font-black tracking-tight text-white">Portal de Personal (U.G.)</h1>
          <p className="text-xs text-slate-400">
            Acceso a Cuadrantes, Servicios de Guardia (24h) e Imaginarias
          </p>
        </div>

        <div className="bg-slate-800/90 backdrop-blur-md rounded-3xl border border-slate-700/80 shadow-2xl p-6 sm:p-8 space-y-5">
          {pasoCambioCredenciales ? (
            <form onSubmit={handleGuardarNuevasCredenciales} className="space-y-4">
              <div className="flex items-center gap-2 p-3 bg-amber-500/15 border border-amber-500/30 rounded-2xl text-amber-300 text-xs">
                <Sparkles className="w-5 h-5 shrink-0 text-amber-400" />
                <div>
                  <p className="font-bold text-amber-200">Primer Acceso Detectado</p>
                  <p className="text-[11px] opacity-90">
                    Define tu contraseña personal (mínimo 6 caracteres) antes de ver tu cuadrante.
                  </p>
                </div>
              </div>

              {personaAutenticada && (
                <div className="p-3 bg-slate-900/60 rounded-xl border border-slate-700/60 flex items-center justify-between">
                  <div>
                    <span className="text-[10px] uppercase font-bold text-slate-400">Titular:</span>
                    <p className="text-sm font-bold text-white">{personaAutenticada.nombre}</p>
                  </div>
                  <span className="px-2.5 py-1 rounded-full text-[11px] font-bold bg-blue-500/20 text-blue-300">
                    {personaAutenticada.empleo === 'ROL 1' ? 'ROL 1' : 'ROL 2'}
                  </span>
                </div>
              )}

              {error && (
                <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl text-rose-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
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
                    value={nuevoUsername}
                    className="w-full bg-slate-900/50 border border-slate-700 rounded-xl py-2.5 pl-10 pr-3 text-xs text-slate-400 font-mono cursor-not-allowed"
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
                    className="w-full bg-slate-900/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                  <button
                    type="button"
                    onClick={() => setShowNewPassword(!showNewPassword)}
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-white p-1"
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
                    className="w-full bg-slate-900/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-3 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                </div>
              </div>

              <button
                type="submit"
                disabled={guardandoNuevasCreds}
                className="w-full py-3 bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-emerald-600/30 flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
              >
                {guardandoNuevasCreds ? (
                  <span>Guardando y entrando...</span>
                ) : (
                  <>
                    <CheckCircle2 className="w-4 h-4" />
                    <span>Guardar Contraseña y Ver Mi Cuadrante</span>
                  </>
                )}
              </button>
            </form>
          ) : (
            <form onSubmit={handleLogin} className="space-y-4">
              {error && (
                <div className="p-3 bg-rose-500/20 border border-rose-500/40 rounded-xl text-rose-300 text-xs flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 mt-0.5" />
                  <span>{error}</span>
                </div>
              )}

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">Usuario + Rol:</label>
                <div className="relative">
                  <User className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    type="text"
                    required
                    value={identificador}
                    onChange={(e) => setIdentificador(e.target.value)}
                    placeholder="Ej: sanchezrol1 o sanchezrol2"
                    className="w-full bg-slate-900/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-3 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-slate-300 mb-1.5">Contraseña:</label>
                <div className="relative">
                  <Lock className="absolute left-3.5 top-3 w-4 h-4 text-slate-400" />
                  <input
                    type={showPassword ? 'text' : 'password'}
                    required
                    value={password}
                    onChange={(e) => setPassword(e.target.value)}
                    placeholder="Contraseña inicial o personal"
                    className="w-full bg-slate-900/80 border border-slate-700 rounded-xl py-2.5 pl-10 pr-10 text-xs text-white placeholder-slate-500 focus:outline-none focus:border-blue-500 font-medium"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword(!showPassword)}
                    className="absolute right-3 top-2.5 text-slate-400 hover:text-white p-1"
                  >
                    {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                  </button>
                </div>
              </div>

              <div className="p-3 bg-slate-900/70 border border-slate-700/60 rounded-xl text-[11px] text-slate-300 leading-relaxed">
                <p className="font-bold text-slate-200 flex items-center gap-1 mb-0.5">
                  <KeyRound className="w-3.5 h-3.5 text-amber-400" />
                  ¿Es tu primer acceso?
                </p>
                Introduce tu <strong>apellido + rol</strong> en minúsculas y sin espacios tanto en usuario como en contraseña (ej:{' '}
                <code className="bg-slate-800 px-1 py-0.5 rounded text-amber-300 font-mono">sanchezrol1</code>
                ).
              </div>

              <button
                type="submit"
                disabled={loading}
                className="w-full py-3 bg-gradient-to-r from-blue-600 to-indigo-600 hover:from-blue-500 hover:to-indigo-500 text-white font-bold text-xs rounded-xl shadow-lg shadow-blue-600/30 flex items-center justify-center gap-2 transition disabled:opacity-50 cursor-pointer"
              >
                {loading ? (
                  <span>Comprobando acceso...</span>
                ) : (
                  <>
                    <span>Acceder al Portal</span>
                    <ArrowRight className="w-4 h-4" />
                  </>
                )}
              </button>
            </form>
          )}

          <div className="pt-2 border-t border-slate-700/60 flex items-center justify-between text-xs text-slate-400">
            <span>¿Eres administrador del sistema?</span>
            <button
              type="button"
              onClick={onGoToAdminLogin}
              className="font-bold text-blue-400 hover:text-blue-300 underline cursor-pointer"
            >
              Acceso Gestión
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
