import React from 'react';
import { ShieldAlert, ArrowLeft } from 'lucide-react';

interface AltaPublicaViewProps {
  onComplete?: () => void;
}

export const AltaPublicaView: React.FC<AltaPublicaViewProps> = ({ onComplete }) => {
  return (
    <div className="flex min-h-screen items-center justify-center bg-slate-950 p-4 font-sans text-slate-100">
      <div className="w-full max-w-md rounded-3xl border border-slate-800 bg-slate-900 p-6 sm:p-8 shadow-2xl space-y-5 text-center">
        <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/20 text-amber-400">
          <ShieldAlert className="h-6 w-6" />
        </div>
        <div className="space-y-2">
          <h1 className="text-lg font-black text-white">Autorregistro Deshabilitado</h1>
          <p className="text-xs text-slate-400 leading-relaxed">
            Las altas de personal son gestionadas exclusivamente por la Administración. Si formas parte de la plantilla, inicia sesión con tu usuario+rol asignado.
          </p>
        </div>
        <button
          type="button"
          onClick={() => {
            if (typeof window !== 'undefined') {
              window.history.replaceState(null, '', window.location.pathname);
            }
            if (onComplete) onComplete();
          }}
          className="w-full rounded-xl bg-blue-600 hover:bg-blue-500 py-2.5 text-xs font-bold text-white flex items-center justify-center gap-2 transition cursor-pointer"
        >
          <ArrowLeft className="h-4 w-4" />
          <span>Ir a la Pantalla de Acceso</span>
        </button>
      </div>
    </div>
  );
};
