import React from 'react';
import { Persona, Grupo } from '../../types';
import { Lock } from 'lucide-react';

interface CompletarPerfilModalProps {
  isOpen: boolean;
  uid: string;
  userEmail?: string;
  currentPersona?: Persona | null;
  initialGrupo?: Grupo;
  onSuccess: () => void;
}

/**
 * La edición de perfil por parte de usuarios está deshabilitada.
 * Solo la Administración gestiona fichas de personal.
 */
export const CompletarPerfilModal: React.FC<CompletarPerfilModalProps> = ({
  isOpen,
  onSuccess,
}) => {
  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/80 backdrop-blur-xs p-4">
      <div className="bg-white dark:bg-slate-900 rounded-3xl shadow-2xl border border-slate-200 dark:border-slate-800 max-w-md w-full p-6 text-center space-y-4">
        <div className="mx-auto w-12 h-12 rounded-2xl bg-slate-100 dark:bg-slate-800 flex items-center justify-center text-slate-600 dark:text-slate-300">
          <Lock className="w-6 h-6" />
        </div>
        <div className="space-y-1.5">
          <h3 className="text-base font-black text-slate-900 dark:text-white">
            Perfil Gestionado por Administración
          </h3>
          <p className="text-xs text-slate-500 dark:text-slate-400">
            Los usuarios no pueden crear ni modificar datos de su ficha. Contacta con el administrador si necesitas actualizar tus datos.
          </p>
        </div>
        <button
          type="button"
          onClick={onSuccess}
          className="w-full py-2.5 rounded-xl bg-slate-900 text-white text-xs font-bold hover:bg-slate-800 cursor-pointer"
        >
          Continuar
        </button>
      </div>
    </div>
  );
};
