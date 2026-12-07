import { useState, useMemo, FC } from 'react';
import { ServicioDiaUS, MetricasCuadranteUS, MetricasIndividualesUS } from '../../types/usTypes';
import { Persona, CuadranteMaestro } from '../../types';
import { calcularMetricasCuadranteUS } from '../../services/cuadranteUSMetricsService';
import { clasificarDiaUS } from '../../services/cuadranteUSCalendarHelper';
import {
  Calendar,
  Search,
  Filter,
  Download,
  Info,
  Clock,
  Sun,
  Moon,
  Shield,
  Briefcase,
  Palmtree,
  FileText,
  HeartHandshake,
  CheckCircle2,
  Loader2,
} from 'lucide-react';
import { descargarCuadranteUSExcel } from '../../services/excelUSCuadranteExport';
import { maskNombreUsuario } from '../../utils/ugNomenclatura';

interface CuadranteUSMensualViewProps {
  cuadrante: CuadranteMaestro;
  serviciosUS: ServicioDiaUS[];
  personasUS: Persona[];
  metricasUS?: MetricasCuadranteUS;
  currentPersonaId?: string;
  isAdmin?: boolean;
  onEditDia?: (servicio: ServicioDiaUS) => void;
}

export const CuadranteUSMensualView: FC<CuadranteUSMensualViewProps> = ({
  cuadrante,
  serviciosUS,
  personasUS,
  metricasUS,
  currentPersonaId,
  isAdmin,
  onEditDia,
}) => {
  const [searchTerm, setSearchTerm] = useState('');
  const [filterTipo, setFilterTipo] = useState<'TODOS' | 'DIURNO' | 'NOCTURNO' | 'AUSENCIAS'>('TODOS');
  const [selectedPersonaId, setSelectedPersonaId] = useState<string | null>(null);

  // Lista de meses disponibles en los servicios
  const mesesDisponibles = useMemo(() => {
    const mesesMap = new Map<string, { key: string; label: string; count: number }>();
    const nombresMeses: Record<string, string> = {
      '01': 'Enero',
      '02': 'Febrero',
      '03': 'Marzo',
      '04': 'Abril',
      '05': 'Mayo',
      '06': 'Junio',
      '07': 'Julio',
      '08': 'Agosto',
      '09': 'Septiembre',
      '10': 'Octubre',
      '11': 'Noviembre',
      '12': 'Diciembre',
    };

    serviciosUS.forEach((s) => {
      if (s.fecha) {
        const [year, month] = s.fecha.split('-');
        const key = `${year}-${month}`;
        if (!mesesMap.has(key)) {
          const nombre = nombresMeses[month] || month;
          mesesMap.set(key, { key, label: `${nombre} ${year}`, count: 1 });
        } else {
          mesesMap.get(key)!.count += 1;
        }
      }
    });

    return Array.from(mesesMap.values());
  }, [serviciosUS]);

  const [selectedMesKey, setSelectedMesKey] = useState<string>('TODOS');

  // Servicios filtrados por mes
  const serviciosFiltradosPorMes = useMemo(() => {
    if (selectedMesKey === 'TODOS') return serviciosUS;
    return serviciosUS.filter((s) => s.fecha.startsWith(selectedMesKey));
  }, [serviciosUS, selectedMesKey]);

  // Filtrar personas US estrictamente y ordenar según el orden de rotación (orden del archivo Excel)
  const personasFiltradas = useMemo(() => {
    return personasUS
      .filter((p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === 'US')
      .filter((p) => {
        if (!searchTerm.trim()) return true;
        const nombreVisible = maskNombreUsuario(p.nombre, {
          isAdmin: Boolean(isAdmin),
          ownPersonaId: currentPersonaId || null,
          targetPersonaId: p.id,
        });
        const matchSearch =
          nombreVisible.toLowerCase().includes(searchTerm.toLowerCase()) ||
          (Boolean(isAdmin) && p.nombre.toLowerCase().includes(searchTerm.toLowerCase()));
        return matchSearch;
      })
      .sort((a, b) => {
        const ordA = a.ordenRotacion !== undefined && a.ordenRotacion !== null ? a.ordenRotacion : 9999;
        const ordB = b.ordenRotacion !== undefined && b.ordenRotacion !== null ? b.ordenRotacion : 9999;
        if (ordA !== ordB) return ordA - ordB;
        return a.nombre.localeCompare(b.nombre);
      });
  }, [personasUS, searchTerm, isAdmin, currentPersonaId]);

  // Mapa rápido de nombres para resolución
  const personasMap = useMemo(() => {
    const map = new Map<string, Persona>();
    personasUS.forEach((p) => map.set(p.id, p));
    return map;
  }, [personasUS]);

  // Obtener estado/código de cada persona en cada día
  const getEstadoEnDia = (servicio: ServicioDiaUS, personaId: string): {
    codigo: 'D' | 'N' | 'I' | 'PR' | 'V' | 'PER' | 'AP' | 'L' | 'B';
    label: string;
    horas: number;
    badgeClass: string;
    tooltip: string;
  } => {
    const persona = personasMap.get(personaId);
    const pNombreNorm = persona?.nombre?.trim().toUpperCase();

    // 1. Ausencias
    const aus = servicio.ausencias?.find(
      (a) => a.personaId === personaId || (pNombreNorm && (a as any).personaNombre?.trim().toUpperCase() === pNombreNorm)
    );
    if (aus) {
      const horasAusencia = servicio.esLaborable ? 7.0 : 0;
      if (aus.tipo === 'V') {
        return {
          codigo: 'V',
          label: 'Vacaciones',
          horas: horasAusencia,
          badgeClass: 'bg-cyan-500 text-white font-bold',
          tooltip: `Vacaciones (${horasAusencia}h${servicio.esLaborable ? '' : ' no laborable'})`,
        };
      }
      if (aus.tipo === 'P' || (aus.tipo as string) === 'PER') {
        return {
          codigo: 'PER',
          label: 'Permiso',
          horas: horasAusencia,
          badgeClass: 'bg-rose-500 text-white font-bold',
          tooltip: `Permiso (${horasAusencia}h${servicio.esLaborable ? '' : ' no laborable'})`,
        };
      }
      if (aus.tipo === 'AP') {
        return {
          codigo: 'AP',
          label: 'Asuntos Propios',
          horas: horasAusencia,
          badgeClass: 'bg-teal-600 text-white font-bold',
          tooltip: `Asuntos Propios (${horasAusencia}h${servicio.esLaborable ? '' : ' no laborable'})`,
        };
      }
      if (aus.tipo === 'BAJA_MEDICA' || (aus as any).tipo === 'BAJA' || (aus as any).tipo === 'B') {
        return {
          codigo: 'B',
          label: 'Ausencia Cubierta',
          horas: 0,
          badgeClass: 'bg-rose-600 text-white font-bold',
          tooltip: 'Ausencia Cubierta (0h)',
        };
      }
    }

    // 2. Diurno Activo
    const esDiurnoActivo = servicio.diurno?.titulares?.some(
      (t) => t.personaIdReal === personaId || (t as any).personaId === personaId || (pNombreNorm && (t as any).nombre?.trim().toUpperCase() === pNombreNorm)
    );
    if (esDiurnoActivo) {
      return {
        codigo: 'D',
        label: 'Diurno',
        horas: 12,
        badgeClass: 'bg-blue-600 text-white font-black shadow-2xs',
        tooltip: 'Turno Diurno: 07:00 a 19:00 (12h)',
      };
    }

    // 2b. Diurno Cedido por Cambio vs Ausencia Cubierta
    const slotDiurnoOriginal = servicio.diurno?.titulares?.find(
      (t) =>
        t.personaIdOriginal === personaId &&
        t.personaIdReal &&
        t.personaIdReal !== personaId
    );
    if (slotDiurnoOriginal) {
      const sAny = slotDiurnoOriginal as any;
      const motivo = (sAny.motivoCambio || '').toUpperCase();
      const esBaja =
        sAny.tipoOrigen === 'AUSENCIA' ||
        sAny.tipoOrigen === 'BAJA' ||
        sAny.estadoAsignacion === 'CUBIERTO_POR_IMAGINARIA' ||
        sAny.estadoAsignacion === 'BAJA' ||
        motivo.includes('BAJA') ||
        motivo.includes('AUSENCIA') ||
        motivo.includes('INDISPOSIC');

      if (esBaja) {
        return {
          codigo: 'B',
          label: 'Ausencia Cubierta Diurna',
          horas: 0,
          badgeClass: 'bg-rose-600 text-white font-bold',
          tooltip: 'Ausencia Cubierta Diurna (Cubierto)',
        };
      } else {
        return {
          codigo: 'D',
          label: 'Diurno Cedido',
          horas: 0,
          badgeClass: 'bg-sky-200 text-sky-800 border border-sky-400 border-dashed font-bold',
          tooltip: 'Turno Diurno Cedido por Cambio Autorizado (0h)',
        };
      }
    }

    // 3. Nocturno Activo
    const esNocturnoActivo = servicio.nocturno?.titulares?.some(
      (t) => t.personaIdReal === personaId || (t as any).personaId === personaId || (pNombreNorm && (t as any).nombre?.trim().toUpperCase() === pNombreNorm)
    );
    if (esNocturnoActivo) {
      const horasNoche = servicio.esNocturnoProlongado ? 12.75 : 12;
      const horarioFin = servicio.esNocturnoProlongado ? '07:45' : '07:00';
      return {
        codigo: 'N',
        label: 'Nocturno',
        horas: horasNoche,
        badgeClass: 'bg-indigo-900 text-indigo-100 border border-indigo-500/40 font-black shadow-2xs',
        tooltip: `Turno Nocturno: 19:00 a ${horarioFin} (${horasNoche}h)`,
      };
    }

    // 3b. Nocturno Cedido por Cambio vs Ausencia Cubierta
    const slotNocturnoOriginal = servicio.nocturno?.titulares?.find(
      (t) =>
        t.personaIdOriginal === personaId &&
        t.personaIdReal &&
        t.personaIdReal !== personaId
    );
    if (slotNocturnoOriginal) {
      const sAny = slotNocturnoOriginal as any;
      const motivo = (sAny.motivoCambio || '').toUpperCase();
      const esBaja =
        sAny.tipoOrigen === 'AUSENCIA' ||
        sAny.tipoOrigen === 'BAJA' ||
        sAny.estadoAsignacion === 'CUBIERTO_POR_IMAGINARIA' ||
        sAny.estadoAsignacion === 'BAJA' ||
        motivo.includes('BAJA') ||
        motivo.includes('AUSENCIA') ||
        motivo.includes('INDISPOSIC');

      if (esBaja) {
        return {
          codigo: 'B',
          label: 'Ausencia Cubierta Nocturna',
          horas: 0,
          badgeClass: 'bg-rose-600 text-white font-bold',
          tooltip: 'Ausencia Cubierta Nocturna (Cubierto)',
        };
      } else {
        return {
          codigo: 'N',
          label: 'Nocturno Cedido',
          horas: 0,
          badgeClass: 'bg-indigo-100 text-indigo-800 border border-indigo-300 border-dashed font-bold',
          tooltip: 'Turno Nocturno Cedido por Cambio Autorizado (0h)',
        };
      }
    }

    // 4. Imaginaria Activa
    if (
      servicio.imaginaria?.personaIdReal === personaId ||
      (servicio.imaginaria as any)?.personaId === personaId ||
      (pNombreNorm && (servicio.imaginaria as any)?.nombre?.trim().toUpperCase() === pNombreNorm)
    ) {
      return {
        codigo: 'I',
        label: 'Imaginaria',
        horas: 0,
        badgeClass: 'bg-amber-500 text-white font-bold',
        tooltip: 'Imaginaria U.S. de 24h (Disponibilidad)',
      };
    }

    // 4b. Imaginaria Cedida
    if (
      servicio.imaginaria?.personaIdOriginal === personaId &&
      servicio.imaginaria?.personaIdReal &&
      servicio.imaginaria.personaIdReal !== personaId
    ) {
      return {
        codigo: 'I',
        label: 'Imaginaria Cedida',
        horas: 0,
        badgeClass: 'bg-amber-100 text-amber-800 border border-amber-300 border-dashed font-bold',
        tooltip: 'Imaginaria Cedida por Cambio Autorizado',
      };
    }

    // 5. Presente
    const esPresente = servicio.presentes?.some(
      (pr) => pr.personaIdReal === personaId || (pr as any).personaId === personaId || (pNombreNorm && (pr as any).nombre?.trim().toUpperCase() === pNombreNorm)
    );
    if (esPresente) {
      return {
        codigo: 'PR',
        label: 'Presente',
        horas: 7.0,
        badgeClass: 'bg-emerald-600 text-white font-bold',
        tooltip: 'Jornada de Presente (7h)',
      };
    }

    // 6. Libre / Descanso
    return {
      codigo: 'L',
      label: 'Libre',
      horas: 0,
      badgeClass: 'text-slate-300 dark:text-slate-600 font-normal',
      tooltip: 'Descanso / Libre',
    };
  };

  // Métricas globales para todo el periodo (usadas cuando selectedMesKey === 'TODOS')
  const metricasGlobales = useMemo(() => {
    // Normativa U.S. vigente: no se descuentan horas a las horas mensuales (ajuste = 0h).
    // Horas máximas = totalDiasLaborables * 7.0h (154h exactas para 22 días laborables)
    const ajuste = 0;
    if (serviciosUS && serviciosUS.length > 0) {
      return calcularMetricasCuadranteUS(serviciosUS, personasUS || [], ajuste);
    }
    return (
      metricasUS ||
      calcularMetricasCuadranteUS(
        serviciosUS || [],
        personasUS || [],
        ajuste
      )
    );
  }, [metricasUS, serviciosUS, personasUS]);

  // Métricas calculadas para el mes seleccionado (normativa U.S.: 0h de descuento)
  const metricasMesSeleccionado = useMemo(() => {
    if (selectedMesKey === 'TODOS') return null;
    const ajuste = 0;
    return calcularMetricasCuadranteUS(
      serviciosFiltradosPorMes || [],
      personasUS || [],
      ajuste
    );
  }, [selectedMesKey, serviciosFiltradosPorMes, personasUS]);

  // FILTRO MENSUAL CRÍTICO:
  // Cuando selectedMesKey !== 'TODOS', las métricas se obtienen EXCLUSIVAMENTE de los servicios del mes seleccionado.
  // Cuando selectedMesKey === 'TODOS', se utiliza el acumulado global del periodo completo.
  const metricasFinales = selectedMesKey === 'TODOS' ? metricasGlobales : metricasMesSeleccionado;

  // Función para obtener las métricas de una persona específica con cálculo en vivo si hace falta
  const getMetricasPersona = (p: Persona): MetricasIndividualesUS => {
    let m = metricasFinales?.detallePorPersona?.[p.id];
    if (!m) {
      const pNorm = p.nombre.trim().toUpperCase();
      const matchKey = Object.keys(metricasFinales?.detallePorPersona || {}).find(
        (k) => metricasFinales?.detallePorPersona[k]?.nombre?.trim().toUpperCase() === pNorm
      );
      if (matchKey) {
        m = metricasFinales?.detallePorPersona[matchKey];
      }
    }

    if (!m) {
      const ajuste = 0;
      const serviciosContexto = selectedMesKey === 'TODOS' ? (serviciosUS || []) : (serviciosFiltradosPorMes || []);
      const res = calcularMetricasCuadranteUS(serviciosContexto, [p], ajuste);
      m = res.detallePorPersona[p.id];
    }
    return m;
  };

  const [isExportingExcel, setIsExportingExcel] = useState(false);

  // Exportar a Excel con formato enriquecido idéntico a la app
  const handleExportExcel = async () => {
    if (isExportingExcel) return;
    try {
      setIsExportingExcel(true);
      await descargarCuadranteUSExcel(
        cuadrante,
        serviciosUS,
        personasUS,
        selectedMesKey,
        {
          isAdmin: Boolean(isAdmin),
          ownPersonaId: currentPersonaId || null,
        }
      );
    } catch (err) {
      console.error('Error al exportar Excel de U.S.:', err);
    } finally {
      setIsExportingExcel(false);
    }
  };

  return (
    <div className="space-y-4">
      {/* Controles de Vista & Filtros */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 bg-white dark:bg-slate-900 p-4 rounded-2xl border border-slate-200 dark:border-slate-800 shadow-xs">
        <div className="flex items-center gap-2 flex-1 max-w-md">
          <div className="relative w-full">
            <Search className="w-4 h-4 absolute left-3 top-2.5 text-slate-400" />
            <input
              type="text"
              placeholder="Buscar personal de U.S. por nombre..."
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              className="w-full pl-9 pr-3 py-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 text-xs text-slate-900 dark:text-white focus:outline-none focus:border-blue-500"
            />
          </div>
        </div>

        <div className="flex items-center gap-2 flex-wrap">
          {selectedPersonaId && (
            <button
              onClick={() => setSelectedPersonaId(null)}
              className="text-xs text-blue-600 dark:text-blue-400 font-bold hover:underline cursor-pointer"
            >
              Mostrar todos
            </button>
          )}

          <button
            onClick={handleExportExcel}
            disabled={isExportingExcel}
            className="flex items-center gap-1.5 px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 disabled:opacity-60 text-white text-xs font-bold transition shadow-xs cursor-pointer"
          >
            {isExportingExcel ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <Download className="w-3.5 h-3.5" />
            )}
            <span>{isExportingExcel ? 'Generando Excel...' : 'Descargar Excel'}</span>
          </button>
        </div>
      </div>

      {/* Leyenda Visual */}
      <div className="p-3.5 bg-slate-50 dark:bg-slate-900/60 rounded-2xl border border-slate-200 dark:border-slate-800 text-xs">
        <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-2 flex items-center gap-1.5">
          <Info className="w-3.5 h-3.5 text-blue-500" />
          <span>Leyenda de Turnos y Códigos U.S. (12 Horas):</span>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-blue-600 text-white font-black flex items-center justify-center text-[10px]">
              D
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Diurno (07:00 a 19:00 - <strong>12h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-sky-200 text-sky-800 border border-sky-400 border-dashed font-black flex items-center justify-center text-[10px]">
              D
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Diurno Cedido (<strong>0h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-indigo-900 text-indigo-100 border border-indigo-500 font-black flex items-center justify-center text-[10px]">
              N
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Nocturno (19:00 a 07:00 / 07:45 - <strong>12h / 12.75h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-indigo-100 text-indigo-800 border border-indigo-300 border-dashed font-black flex items-center justify-center text-[10px]">
              N
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Nocturno Cedido (<strong>0h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-amber-500 text-white font-black flex items-center justify-center text-[10px]">
              I
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Imaginaria (<strong>24h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-amber-100 text-amber-800 border border-amber-300 border-dashed font-black flex items-center justify-center text-[10px]">
              I
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Imaginaria Cedida
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-rose-600 text-white font-black flex items-center justify-center text-[10px]">
              B
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Ausencia Cubierta
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-7 h-6 rounded-md bg-emerald-600 text-white font-black flex items-center justify-center text-[10px]">
              PR
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Presente (<strong>7h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-6 h-6 rounded-md bg-cyan-500 text-white font-black flex items-center justify-center text-[10px]">
              V
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Vacaciones (<strong>7h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-8 h-6 rounded-md bg-rose-500 text-white font-black flex items-center justify-center text-[10px]">
              PER
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Permiso (<strong>7h</strong>)
            </span>
          </div>

          <div className="flex items-center gap-1.5">
            <span className="w-7 h-6 rounded-md bg-teal-600 text-white font-black flex items-center justify-center text-[10px]">
              AP
            </span>
            <span className="text-slate-700 dark:text-slate-300 font-semibold text-[11px]">
              Asuntos Propios (<strong>7h</strong>)
            </span>
          </div>
        </div>
      </div>

      {/* Selector de Mes / Vista del Periodo Completo */}
      {mesesDisponibles.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 p-1.5 bg-slate-100 dark:bg-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-700/60">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              onClick={() => setSelectedMesKey('TODOS')}
              className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                selectedMesKey === 'TODOS'
                  ? 'bg-blue-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-700/60'
              }`}
            >
              Periodo Completo ({serviciosUS.length} días)
            </button>
            {mesesDisponibles.map((m) => (
              <button
                key={m.key}
                type="button"
                onClick={() => setSelectedMesKey(m.key)}
                className={`px-3 py-1.5 rounded-xl text-xs font-bold transition-all cursor-pointer ${
                  selectedMesKey === m.key
                    ? 'bg-blue-600 text-white shadow-xs'
                    : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-100 hover:bg-slate-200/60 dark:hover:bg-slate-700/60'
                }`}
              >
                {m.label} ({m.count}d)
              </button>
            ))}
          </div>

          <div className="px-3 py-1 bg-white dark:bg-slate-900 rounded-xl border border-slate-200 dark:border-slate-700 text-xs font-mono flex items-center gap-2">
            <span className="text-[10px] uppercase font-bold text-slate-400">Máx. Periodo:</span>
            <span className="font-extrabold text-blue-600 dark:text-blue-400">
              {metricasFinales?.horasMaximasReferencia ?? 0}h máx
            </span>
            <span className="text-[10px] text-slate-500 font-normal">
              (tope {((metricasFinales?.totalDiasLaborables ?? 0) * 7.0).toFixed(1)}h | {metricasFinales?.totalDiasLaborables ?? 0} días lab.)
            </span>
          </div>
        </div>
      )}

      {/* Matriz Mensual Scrollable */}
      <div className="rounded-2xl border border-slate-200 bg-white dark:border-slate-800 dark:bg-slate-900 shadow-sm overflow-hidden">
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs border-collapse">
            <thead>
              <tr className="bg-slate-900 text-white text-[10px] uppercase tracking-wider font-bold">
                <th className="sticky left-0 z-20 bg-slate-900 p-3 min-w-[180px] shadow-sm border-r border-slate-800">
                  Personal U.S.
                </th>
                {serviciosFiltradosPorMes.map((s) => {
                  const numDia = s.fecha.split('-')[2];
                  const nombresDias = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];
                  const nombreDia = nombresDias[s.diaSemana];
                  return (
                    <th
                      key={s.fecha}
                      className={`p-1.5 text-center min-w-[36px] border-r border-slate-800/60 transition group ${
                        s.esFestivo
                          ? 'bg-amber-950/80 text-amber-300 border-amber-800/50'
                          : s.esFinDeSemana
                          ? 'bg-slate-800 text-amber-300'
                          : ''
                      } ${isAdmin && onEditDia ? 'cursor-pointer hover:bg-blue-800' : ''}`}
                      onClick={() => {
                        if (isAdmin && onEditDia) onEditDia(s);
                      }}
                      title={
                        s.esFestivo
                          ? `Día ${s.fecha}: FESTIVO${s.nombreFestivo ? ` (${s.nombreFestivo})` : ''}${isAdmin && onEditDia ? ' - Haz clic para editar' : ''}`
                          : isAdmin && onEditDia
                          ? `Día ${s.fecha} - Haz clic para editar asignaciones/presentes/permisos`
                          : undefined
                      }
                    >
                      <div className="font-extrabold text-[11px] group-hover:scale-110 transition-transform flex flex-col items-center">
                        <span>{numDia}</span>
                        {s.esFestivo && (
                          <span className="w-1.5 h-1.5 rounded-full bg-amber-400 mt-0.5" title={s.nombreFestivo || 'Festivo'} />
                        )}
                      </div>
                      <div className={`text-[9px] ${s.esFestivo ? 'font-bold text-amber-300' : 'opacity-70'}`}>{nombreDia}</div>
                    </th>
                  );
                })}
                <th className="p-2 text-center bg-blue-950 text-blue-200 border-l border-slate-800 font-black">
                  D
                </th>
                <th className="p-2 text-center bg-indigo-950 text-indigo-200 border-l border-slate-800 font-black">
                  N
                </th>
                <th className="p-2 text-center bg-slate-950 text-amber-300 border-l border-slate-800 font-black">
                  F.S.
                </th>
                <th className="p-2 text-center bg-slate-950 text-white border-l border-slate-800 font-black">
                  Total Serv.
                </th>
                <th className="p-2 text-center bg-emerald-950 text-emerald-300 border-l border-slate-800 font-black min-w-[100px]">
                  Horas / Máx
                </th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
              {personasFiltradas.map((p, idx) => {
                const met = getMetricasPersona(p);
                const isSelected = selectedPersonaId === p.id;
                const nombreVisible = maskNombreUsuario(p.nombre, {
                  isAdmin: Boolean(isAdmin),
                  ownPersonaId: currentPersonaId || null,
                  targetPersonaId: p.id,
                });

                return (
                  <tr
                    key={p.id}
                    className={`transition-colors ${
                      isSelected
                        ? 'bg-blue-50/70 dark:bg-blue-950/40 font-semibold'
                        : idx % 2 === 0
                        ? 'bg-white dark:bg-slate-900'
                        : 'bg-slate-50/50 dark:bg-slate-800/30'
                    } hover:bg-blue-50/40 dark:hover:bg-blue-950/20`}
                  >
                    {/* Nombre y Rol (Columna fija a la izquierda) */}
                    <td
                      onClick={() => setSelectedPersonaId(isSelected ? null : p.id)}
                      className="sticky left-0 z-10 bg-inherit p-2.5 text-xs font-semibold text-slate-800 dark:text-slate-100 border-r border-slate-200 dark:border-slate-800 flex items-center justify-between gap-1.5 cursor-pointer shadow-xs"
                    >
                      <div className="truncate">
                        <span className="font-bold block truncate">{nombreVisible}</span>
                        <span className="text-[10px] text-slate-400 font-mono">
                          {p.empleo} • #{p.ordenRotacion || idx + 1}
                        </span>
                      </div>
                    </td>

                    {/* Celdas de Días */}
                    {serviciosFiltradosPorMes.map((s) => {
                      const est = getEstadoEnDia(s, p.id);
                      return (
                        <td
                          key={s.fecha}
                          title={`${nombreVisible}: ${est.tooltip}${isAdmin && onEditDia ? ' (Haz clic para editar este día)' : ''}`}
                          onClick={() => {
                            if (isAdmin && onEditDia) onEditDia(s);
                          }}
                          className={`p-1 text-center border-r border-slate-100 dark:border-slate-800/60 ${
                            s.esFinDeSemana ? 'bg-amber-500/5' : ''
                          } ${isAdmin && onEditDia ? 'cursor-pointer hover:bg-blue-100/60 dark:hover:bg-blue-900/40' : ''}`}
                        >
                          <span
                            className={`inline-flex items-center justify-center w-6 h-6 text-[10px] rounded-md transition ${est.badgeClass}`}
                          >
                            {est.codigo}
                          </span>
                        </td>
                      );
                    })}

                    {/* Resumen por persona */}
                    <td className="p-2 text-center text-xs font-bold text-blue-700 dark:text-blue-300 bg-blue-50/30 dark:bg-blue-950/20 border-l border-slate-200 dark:border-slate-800 font-mono">
                      {met?.totalDiurnos ?? '-'}
                    </td>
                    <td className="p-2 text-center text-xs font-bold text-indigo-700 dark:text-indigo-300 bg-indigo-50/30 dark:bg-indigo-950/20 border-l border-slate-200 dark:border-slate-800 font-mono">
                      {met?.totalNocturnos ?? '-'}
                    </td>
                    <td className="p-2 text-center text-xs font-bold text-amber-700 dark:text-amber-300 bg-amber-50/30 dark:bg-amber-950/20 border-l border-slate-200 dark:border-slate-800 font-mono">
                      {met?.totalFinDeSemana ?? '-'}
                    </td>
                    <td className="p-2 text-center text-xs font-extrabold text-slate-900 dark:text-white border-l border-slate-200 dark:border-slate-800 font-mono">
                      {met?.totalServicios ?? '-'}
                    </td>
                    <td className="p-2 text-center text-xs border-l border-slate-200 dark:border-slate-800 bg-emerald-50/40 dark:bg-emerald-950/30 font-mono">
                      <span className="font-black text-emerald-700 dark:text-emerald-300 block">
                        {met?.totalHorasComputables != null ? `${met.totalHorasComputables}h` : '-'}
                      </span>
                      <span className="text-[10px] text-slate-500 font-bold block">
                        / {met?.horasMaximasAsignables ?? metricasFinales?.horasMaximasReferencia ?? '-'}h máx
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
