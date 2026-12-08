import React, { useState, useEffect } from 'react';
import { Modal } from '../common/Modal';
import { Cuenta, Persona } from '../../types';
import {
  asignarPasswordCuentaAdmin,
  restablecerPrimerAccesoIndividual,
  enviarCorreoRestablecimientoPassword,
  buildUsuarioPortalCredentials,
} from '../../services/cuentasService';
import { FIREBASE_RUNTIME_ENV, WRITE_BLOCKED_ERROR_MESSAGE } from '../../firebase/config';
import { getApellidoUG, getRolUG } from '../../utils/ugNomenclatura';
import {
  KeyRound,
  Lock,
  Eye,
  EyeOff,
  RotateCcw,
  Mail,
  AlertCircle,
  AlertTriangle,
  CheckCircle2,
  Info,
} from 'lucide-react';

interface CambiarClaveUsuarioModalProps {
  isOpen: boolean;
  onClose: () => void;
  cuenta: Cuenta | null;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string };
  onUpdated: (feedbackMessage?: string) => Promise<void> | void;
}

export const CambiarClaveUsuarioModal: React.FC<CambiarClaveUsuarioModalProps> = ({
  isOpen,
  onClose,
  cuenta,
  personas,
  adminInfo,
  onUpdated,
}) => {
  const [modo, setModo] = useState<'asignar' | 'primer_acceso'>('asignar');
  const [nuevaPassword, setNuevaPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [requerirCambioEnLogin, setRequerirCambioEnLogin] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [saving, setSaving] = useState(false);
  const [sendingEmail, setSendingEmail] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  useEffect(() => {
    if (isOpen) {
      setModo('asignar');
      setNuevaPassword('');
      setConfirmPassword('');
      setRequerirCambioEnLogin(false);
      setShowPassword(false);
      setError(null);
      setSuccessMsg(null);
    }
  }, [isOpen, cuenta?.uid]);

  if (!isOpen || !cuenta) return null;

  const persona = cuenta.personaId
    ? personas.find((p) => p.id === cuenta.personaId)
    : undefined;
  const displayName = persona ? `${getApellidoUG(persona)} (${getRolUG(persona.empleo)})` : cuenta.nombre;
  const cleanEmail = (cuenta.email || '').trim().toLowerCase();
  const isInternalEmail = cleanEmail.endsWith('.local') || cleanEmail.endsWith('@portal.es');
  const isUsuarioRole = cuenta.rol !== 'ADMIN';

  const expectedInitialUsername = (() => {
    if (persona) {
      return buildUsuarioPortalCredentials(persona.nombre, persona.empleo).username;
    }
    return cuenta.username || buildUsuarioPortalCredentials(cuenta.nombre, 'ROL 2').username;
  })();

  const handleAsignarPassword = async (e: React.FormEvent) => {
    e.preventDefault();
    const passTrim = nuevaPassword.trim();
    if (passTrim.length < 6) {
      setError('La contraseña debe tener al menos 6 caracteres.');
      return;
    }
    if (nuevaPassword !== confirmPassword) {
      setError('Las contraseñas no coinciden.');
      return;
    }

    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await asignarPasswordCuentaAdmin(cuenta.uid, passTrim, adminInfo, {
        requerirCambioEnLogin,
      });
      const msg = `Contraseña actualizada para ${displayName}. Ya puede iniciar sesión con esa clave.`;
      setSuccessMsg(msg);
      await onUpdated(msg);
      setTimeout(() => {
        onClose();
      }, 1400);
    } catch (err: any) {
      const msg = err?.message || '';
      if (msg.includes(WRITE_BLOCKED_ERROR_MESSAGE)) {
        setError(
          'Vista previa protegida (Solo Lectura Firestore): en modo vista previa no se modifican las cuentas de producción. Haz este cambio en la app publicada en producción.'
        );
      } else {
        setError(msg || 'No se pudo actualizar la contraseña de esta cuenta.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleRestablecerPrimerAcceso = async () => {
    setSaving(true);
    setError(null);
    setSuccessMsg(null);
    try {
      const res = await restablecerPrimerAccesoIndividual(cuenta.uid, adminInfo, personas);
      const msg = `Primer acceso restablecido para ${displayName} (${res.cuenta.username}). Si ya había activado su clave anteriormente, recuerda eliminar ${res.cuenta.email} en Firebase Console > Authentication > Users.`;
      setSuccessMsg(msg);
      await onUpdated(msg);
      setTimeout(() => {
        onClose();
      }, 1800);
    } catch (err: any) {
      const msg = err?.message || '';
      if (msg.includes(WRITE_BLOCKED_ERROR_MESSAGE)) {
        setError(
          'Vista previa protegida (Solo Lectura Firestore): en modo vista previa no se modifican las cuentas de producción. Haz este cambio en la app publicada en producción.'
        );
      } else {
        setError(msg || 'No se pudo restablecer el primer acceso.');
      }
    } finally {
      setSaving(false);
    }
  };

  const handleSendResetEmail = async () => {
    setSendingEmail(true);
    setError(null);
    setSuccessMsg(null);
    try {
      await enviarCorreoRestablecimientoPassword(cleanEmail);
      setSuccessMsg(`Enlace oficial de restablecimiento enviado a ${cleanEmail}.`);
    } catch (err: any) {
      setError(err?.message || 'No se pudo enviar el correo de restablecimiento.');
    } finally {
      setSendingEmail(false);
    }
  };

  return (
    <Modal
      id="modal-cambiar-clave-usuario"
      isOpen={isOpen}
      onClose={onClose}
      title="Gestionar Clave de Acceso"
      subtitle={`Cuenta seleccionada: ${displayName}`}
    >
      <div className="space-y-4">
        {FIREBASE_RUNTIME_ENV.blockWrites && (
          <div className="rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200 flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5 text-amber-600" />
            <span>
              <strong>Modo Vista Previa (Solo Lectura):</strong> los cambios en Firestore y Auth están bloqueados para proteger producción.
            </span>
          </div>
        )}

        <div className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs dark:border-slate-800 dark:bg-slate-800/60 space-y-1">
          <p className="font-bold text-slate-900 dark:text-white">{displayName}</p>
          <p className="text-[11px] text-slate-600 dark:text-slate-300 font-mono">
            {isUsuarioRole
              ? `Usuario: ${cuenta.username || expectedInitialUsername} (${cleanEmail})`
              : cleanEmail}
          </p>
        </div>

        {error && (
          <div className="rounded-xl border border-rose-200 bg-rose-50 p-3 text-xs text-rose-800 dark:border-rose-900 dark:bg-rose-950/40 dark:text-rose-300 flex items-start gap-2 leading-relaxed">
            <AlertCircle className="w-4 h-4 shrink-0 mt-0.5 text-rose-600" />
            <span>{error}</span>
          </div>
        )}

        {successMsg && (
          <div className="rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 dark:border-emerald-900 dark:bg-emerald-950/40 dark:text-emerald-300 flex items-start gap-2 leading-relaxed">
            <CheckCircle2 className="w-4 h-4 shrink-0 mt-0.5 text-emerald-600" />
            <span>{successMsg}</span>
          </div>
        )}

        {isUsuarioRole && (
          <div className="grid grid-cols-2 gap-2 rounded-xl bg-slate-100 p-1 dark:bg-slate-800">
            <button
              type="button"
              onClick={() => {
                setModo('asignar');
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold transition cursor-pointer ${
                modo === 'asignar'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              <KeyRound className="w-3.5 h-3.5 text-blue-500" />
              <span>Asignar Nueva Clave</span>
            </button>
            <button
              type="button"
              onClick={() => {
                setModo('primer_acceso');
                setError(null);
              }}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold transition cursor-pointer ${
                modo === 'primer_acceso'
                  ? 'bg-white text-slate-900 shadow-xs dark:bg-slate-900 dark:text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              <RotateCcw className="w-3.5 h-3.5 text-amber-500" />
              <span>Primer Acceso</span>
            </button>
          </div>
        )}

        {modo === 'asignar' ? (
          <form onSubmit={handleAsignarPassword} className="space-y-3.5">
            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Nueva Contraseña (mín. 6 caracteres)
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                <input
                  id="input-admin-user-new-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  value={nuevaPassword}
                  onChange={(e) => setNuevaPassword(e.target.value)}
                  placeholder="Introduce la nueva clave"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-10 text-xs font-mono text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
                <button
                  type="button"
                  onClick={() => setShowPassword(!showPassword)}
                  className="absolute right-3 top-2 p-1 text-slate-400 hover:text-slate-600 dark:hover:text-white cursor-pointer"
                >
                  {showPassword ? <EyeOff className="w-3.5 h-3.5" /> : <Eye className="w-3.5 h-3.5" />}
                </button>
              </div>
            </div>

            <div>
              <label className="block text-xs font-bold text-slate-700 dark:text-slate-300 mb-1">
                Confirmar Nueva Contraseña
              </label>
              <div className="relative">
                <Lock className="absolute left-3 top-2.5 w-4 h-4 text-slate-400" />
                <input
                  id="input-admin-user-confirm-password"
                  type={showPassword ? 'text' : 'password'}
                  required
                  minLength={6}
                  value={confirmPassword}
                  onChange={(e) => setConfirmPassword(e.target.value)}
                  placeholder="Repite la nueva clave"
                  className="w-full rounded-xl border border-slate-200 bg-slate-50 py-2 pl-9 pr-3 text-xs font-mono text-slate-900 focus:border-blue-500 focus:outline-none dark:border-slate-700 dark:bg-slate-800 dark:text-white"
                />
              </div>
            </div>

            {isUsuarioRole && (
              <label className="flex items-center gap-2 text-xs text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={requerirCambioEnLogin}
                  onChange={(e) => setRequerirCambioEnLogin(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
                />
                <span>Pedir al usuario que elija su propia contraseña al iniciar sesión</span>
              </label>
            )}

            <div className="rounded-xl border border-blue-200 bg-blue-50 p-3 text-[11px] text-blue-900 dark:border-blue-900 dark:bg-blue-950/40 dark:text-blue-200 flex items-start gap-2 leading-relaxed">
              <Info className="w-4 h-4 shrink-0 mt-0.5 text-blue-600" />
              <span>
                Si esta cuenta ya tenía una sesión registrada anteriormente en Firebase Authentication y aparece un aviso de cuenta existente, elimínala primero en{' '}
                <strong>Firebase Console → Authentication → Users</strong> ({cleanEmail}) y vuelve a pulsar Guardar.
              </span>
            </div>

            {!isInternalEmail && cleanEmail.includes('@') && (
              <button
                type="button"
                onClick={handleSendResetEmail}
                disabled={sendingEmail || saving}
                className="w-full flex items-center justify-center gap-1.5 rounded-xl border border-blue-200 bg-blue-50 px-3 py-2 text-xs font-bold text-blue-700 hover:bg-blue-100 disabled:opacity-50 dark:border-blue-800 dark:bg-blue-950/40 dark:text-blue-300 cursor-pointer"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>
                  {sendingEmail
                    ? 'Enviando enlace...'
                    : `Enviar email oficial de restablecimiento a ${cleanEmail}`}
                </span>
              </button>
            )}

            <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-asignar-password-admin"
                type="submit"
                disabled={saving}
                className="rounded-xl bg-blue-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-blue-700 disabled:opacity-50 cursor-pointer"
              >
                {saving ? 'Guardando...' : 'Guardar Nueva Contraseña'}
              </button>
            </div>
          </form>
        ) : (
          <div className="space-y-4">
            <div className="rounded-xl border border-amber-200 bg-amber-50 p-3.5 text-xs text-amber-950 dark:border-amber-900 dark:bg-amber-950/40 dark:text-amber-200 space-y-1.5 leading-relaxed">
              <p className="font-bold">Restablecer solo a este usuario a Primer Acceso</p>
              <p className="text-[11px]">
                Preparará únicamente esta cuenta para volver a entrar con{' '}
                <code className="font-mono font-bold">{expectedInitialUsername}</code> en ambos campos y definir una nueva clave personal.
              </p>
              <p className="text-[11px] font-semibold">
                Nota: Si el usuario ya había activado su acceso anteriormente, borra también{' '}
                <code className="font-mono">{cleanEmail}</code> en{' '}
                <strong>Firebase Console → Authentication → Users</strong>.
              </p>
            </div>

            <div className="flex items-center justify-end gap-3 pt-3 border-t border-slate-100 dark:border-slate-800">
              <button
                type="button"
                onClick={onClose}
                disabled={saving}
                className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-semibold text-slate-600 hover:bg-slate-100 dark:border-slate-800 dark:text-slate-300 dark:hover:bg-slate-800 cursor-pointer"
              >
                Cancelar
              </button>
              <button
                id="btn-confirm-reset-individual"
                type="button"
                onClick={handleRestablecerPrimerAcceso}
                disabled={saving}
                className="flex items-center gap-1.5 rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-amber-700 disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>{saving ? 'Restableciendo...' : 'Restablecer Primer Acceso'}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    </Modal>
  );
};
