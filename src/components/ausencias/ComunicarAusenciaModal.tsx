import React from 'react';
import { Persona, ServicioDia } from '../../types';
import { ShieldAlert, X, PhoneCall, Info } from 'lucide-react';
import { getRolUG, getApellidoUGMasked } from '../../utils/ugNomenclatura';

interface ComunicarAusenciaModalProps {
  isOpen: boolean;
  onClose: () => void;
  cuadranteId: string;
  currentPersona: Persona;
  personas: Persona[];
  servicios: ServicioDia[];
  onSuccess: () => void;
}

/**
 * Modal exclusivamente informativo para ausencias sobrevenidas.
 * No permite introducir datos médicos, textos libres ni adjuntar archivos (PDF, JPG, etc.).
 */
export const ComunicarAusenciaModal: React.FC<ComunicarAusenciaModalProps> = ({
  isOpen,
  onClose,
  currentPersona,
  personas,
  servicios,
}) => {
  if (!isOpen) return null;

  const hoyStr = new Date().toISOString().split('T')[0];
  const proximoServicioTitular = (servicios || [])
    .filter((s) => {
      if (!s || s.fecha < hoyStr) return false;
      const t1 = s.titulares?.rol1 || [];
      const t2 = s.titulares?.rol2 || [];
      return (
        t1.some((slot) => slot?.personaIdReal === currentPersona.id) ||
        t2.some((slot) => slot?.personaIdReal === currentPersona.id)
      );
    })
    .sort((a, b) => a.fecha.localeCompare(b.fecha))[0];

  const imagPersona = proximoServicioTitular
    ? (personas || []).find((p) =>
        currentPersona.empleo === 'ROL 1'
          ? p.id === proximoServicioTitular.imaginarias?.rol1?.personaIdReal
          : p.id === proximoServicioTitular.imaginarias?.rol2?.personaIdReal
      )
    : undefined;

  const imagDisplay = imagPersona
    ? getApellidoUGMasked(imagPersona, {
        isAdmin: false,
        ownPersonaId: currentPersona.id,
        ownNombre: currentPersona.nombre,
        targetPersonaId: imagPersona.id,
      })
    : `Imaginaria (${getRolUG(currentPersona.empleo)})`;

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-slate-900/60 backdrop-blur-xs p-4 overflow-y-auto">
      <div className="bg-white rounded-2xl shadow-2xl border border-slate-200 max-w-lg w-full overflow-hidden flex flex-col my-8">
        <div className="px-6 py-4 bg-slate-900 text-white flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="p-2 bg-amber-500/20 text-amber-400 rounded-lg">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-base font-bold">Aviso si no puedes acudir al servicio</h3>
              <p className="text-xs text-slate-300">
                Procedimiento obligatorio de comunicación directa
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="p-1 text-slate-400 hover:text-white rounded-lg hover:bg-slate-800 transition cursor-pointer"
            aria-label="Cerrar"
          >
            <X className="w-5 h-5" />
          </button>
        </div>

        <div className="p-6 space-y-4">
          <div className="p-4 bg-amber-50 border-2 border-amber-300 rounded-xl text-xs space-y-2.5 text-amber-950">
            <div className="flex items-start gap-2.5">
              <PhoneCall className="w-5 h-5 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-1.5">
                <h4 className="font-black text-sm uppercase tracking-wide">
                  Avisa al Administrador y al Imaginaria
                </h4>
                <p className="leading-relaxed font-medium text-amber-900">
                  Si por cualquier causa no puedes acudir a tu servicio asignado, debes{' '}
                  <strong>avisar directamente al Administrador y al Imaginaria</strong> correspondiente de tu mismo rol ({getRolUG(currentPersona.empleo)}) por la vía habitual.
                </p>
              </div>
            </div>

            {proximoServicioTitular && (
              <div className="bg-white/90 border border-amber-200 rounded-lg p-3 flex items-center justify-between text-xs">
                <div>
                  <span className="text-[10px] font-bold uppercase text-slate-500 block">
                    Imaginaria de tu próximo servicio ({proximoServicioTitular.fecha})
                  </span>
                  <span className="font-black text-slate-900">{imagDisplay}</span>
                </div>
                <span className="px-2.5 py-1 rounded-lg bg-amber-100 text-amber-900 font-bold">
                  {getRolUG(currentPersona.empleo)}
                </span>
              </div>
            )}
          </div>

          <div className="p-3.5 bg-slate-50 border border-slate-200 rounded-xl text-xs text-slate-700 flex items-start gap-2.5">
            <Info className="w-4 h-4 text-slate-500 shrink-0 mt-0.5" />
            <p className="leading-relaxed">
              Esta aplicación <strong>no recoge datos ni justificaciones médicas</strong>, ni permite añadir textos ni adjuntar archivos (PDF, JPG u otros documentos). Toda gestión de ausencia se tramita directamente con Administración.
            </p>
          </div>

          <div className="pt-2 flex justify-end border-t border-slate-100">
            <button
              type="button"
              onClick={onClose}
              className="px-5 py-2.5 text-xs font-bold text-white bg-slate-900 hover:bg-slate-800 rounded-xl transition cursor-pointer"
            >
              Entendido
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
