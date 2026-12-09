import React, { useState, useEffect } from 'react';
import {
  Persona,
  Cuenta,
  StatsPersonal,
  AuditLog,
  CuadranteMaestro,
  ServicioDia,
  SolicitudCambio,
  IncidenciaAusencia,
} from '../types';
import { StatCard } from '../components/common/StatCard';
import { formatFecha, formatAccionAudit } from '../utils/formatters';
import { getCuadrantes, getServiciosByCuadranteId } from '../services/cuadranteService';
import {
  getSolicitudesCambio,
  subscribeSolicitudesCambio,
  getSolicitudCambioById,
  aprobarSolicitudAdmin,
  rechazarSolicitudAdmin,
  getUnidadSolicitud,
  getDescripcionTurnoSolicitud,
} from '../services/cambiosService';
import {
  getIncidenciasAusencia,
  ratificarCoberturaAdmin,
} from '../services/ausenciasService';
import {
  getSolicitudesAusenciaUS,
  subscribeAusenciasUS,
  resolverSolicitudAusenciaUS,
} from '../services/ausenciasUSService';
import { SolicitudAusenciaUS } from '../types/usTypes';
import { AdminAusenciasUSModal } from '../components/ausencias/AdminAusenciasUSModal';
import { DetalleAprobacionCambioModal } from '../components/cambios/DetalleAprobacionCambioModal';
import { OrdenRotacionModal } from '../components/rotacion/OrdenRotacionModal';
import { NuevoCicloModal } from '../components/ciclos/NuevoCicloModal';
import {
  Users,
  Shield,
  KeyRound,
  Clock,
  ArrowRight,
  Activity,
  ListOrdered,
  CalendarPlus,
  CheckCircle,
  XCircle,
  ShieldAlert,
  Calendar,
  FileText,
  Palmtree,
  Database,
} from 'lucide-react';
import { AdminTab } from '../components/common/Sidebar';
import {
  getRolUG,
  formatUsuarioUG,
  NOMBRE_GRUPO_UG,
} from '../utils/ugNomenclatura';

interface AdminDashboardPageProps {
  personas: Persona[];
  todasLasPersonas?: Persona[];
  cuentas: Cuenta[];
  stats: StatsPersonal;
  recentLogs: AuditLog[];
  solicitudesCambioProp?: SolicitudCambio[];
  solicitudesAusenciaUSProp?: SolicitudAusenciaUS[];
  onSelectTab: (tab: AdminTab) => void;
  onOpenNewPersonaModal: () => void;
  adminInfo: { uid: string; nombre: string; rol?: string };
  onRefreshPersonal?: () => Promise<void>;
  pendingSolicitudId?: string | null;
  onClearPendingSolicitud?: () => void;
}

export const AdminDashboardPage: React.FC<AdminDashboardPageProps> = ({
  personas,
  todasLasPersonas,
  cuentas,
  stats,
  recentLogs,
  solicitudesCambioProp,
  solicitudesAusenciaUSProp,
  onSelectTab,
  adminInfo,
  onRefreshPersonal,
  pendingSolicitudId,
  onClearPendingSolicitud,
}) => {
  const [cuadranteActivo, setCuadranteActivo] = useState<CuadranteMaestro | null>(null);
  const [servicios, setServicios] = useState<ServicioDia[]>([]);
  const [solicitudesLocal, setSolicitudesLocal] = useState<SolicitudCambio[]>([]);
  const [solicitudesUSLocal, setSolicitudesUSLocal] = useState<SolicitudAusenciaUS[]>([]);
  const [incidencias, setIncidencias] = useState<IncidenciaAusencia[]>([]);
  const [loadingAcciones, setLoadingAcciones] = useState(false);
  const [modalSolicitudAdmin, setModalSolicitudAdmin] = useState<SolicitudCambio | null>(null);

  const hasExternalSolicitudes = solicitudesCambioProp !== undefined;
  const hasExternalAusenciasUS = solicitudesAusenciaUSProp !== undefined;
  const solicitudes = hasExternalSolicitudes ? solicitudesCambioProp : solicitudesLocal;
  const solicitudesUS = hasExternalAusenciasUS ? solicitudesAusenciaUSProp : solicitudesUSLocal;

  // Modales
  const [isRotacionModalOpen, setIsRotacionModalOpen] = useState(false);
  const [isNuevoCicloModalOpen, setIsNuevoCicloModalOpen] = useState(false);
  const [isAdminAusenciasUSOpen, setIsAdminAusenciasUSOpen] = useState(false);

  const cargarDatosOperativos = async (optionsOrEvent?: { skipRealtimeCollections?: boolean } | unknown) => {
    const skipRealtime = Boolean(
      optionsOrEvent &&
        typeof optionsOrEvent === 'object' &&
        'skipRealtimeCollections' in (optionsOrEvent as Record<string, unknown>) &&
        (optionsOrEvent as { skipRealtimeCollections?: boolean }).skipRealtimeCollections
    );
    setLoadingAcciones(true);
    try {
      const cuadrantes = await getCuadrantes({ tipoServicio: 'GUARDIA' });
      const activo =
        cuadrantes.find((c) => c.estado === 'CONFIRMADO' || c.estado === 'SIMULACION') ||
        cuadrantes[0];
      setCuadranteActivo(activo || null);

      if (activo) {
        const srvs = await getServiciosByCuadranteId(activo.id);
        setServicios(srvs);
      }

      if (!skipRealtime) {
        if (!hasExternalSolicitudes) {
          const sols = await getSolicitudesCambio();
          setSolicitudesLocal(sols);
        }

        if (!hasExternalAusenciasUS) {
          const solsUS = await getSolicitudesAusenciaUS();
          setSolicitudesUSLocal(solsUS);
        }
      }

      const incs = activo ? await getIncidenciasAusencia(activo.id) : await getIncidenciasAusencia();
      setIncidencias(incs);
    } catch (err) {
      console.error('Error cargando acciones pendientes admin:', err);
    } finally {
      setLoadingAcciones(false);
    }
  };

  useEffect(() => {
    cargarDatosOperativos({ skipRealtimeCollections: true });

    const unsubscribeSolicitudes = hasExternalSolicitudes
      ? () => {}
      : subscribeSolicitudesCambio((sols) => {
          setSolicitudesLocal(sols);
        });

    const unsubscribeAusenciasUS = hasExternalAusenciasUS
      ? () => {}
      : subscribeAusenciasUS((aus) => {
          setSolicitudesUSLocal(aus);
        });

    return () => {
      unsubscribeSolicitudes();
      unsubscribeAusenciasUS();
    };
  }, [hasExternalSolicitudes, hasExternalAusenciasUS]);

  // Si se abre desde una notificación con referencia específica
  useEffect(() => {
    if (pendingSolicitudId) {
      const abrirSolicitud = async () => {
        let sol = solicitudes.find((s) => s.id === pendingSolicitudId);
        if (!sol) {
          sol = (await getSolicitudCambioById(pendingSolicitudId)) || undefined;
        }
        if (sol) {
          setModalSolicitudAdmin(sol);
        }
        await cargarDatosOperativos();
        if (onClearPendingSolicitud) {
          onClearPendingSolicitud();
        }
      };
      abrirSolicitud();
    }
  }, [pendingSolicitudId, solicitudes]);

  const hoyStr = new Date().toISOString().split('T')[0];
  const mananaStr = new Date(Date.now() + 86400000).toISOString().split('T')[0];

  const servicioHoy = (servicios || []).find((s) => s.fecha === hoyStr);
  const servicioManana = (servicios || []).find((s) => s.fecha === mananaStr);

  // Solicitudes en estado PENDIENTE_ADMIN (ambas unidades: U.G. y U.S.)
  const solicitudesPendientesAdmin = (solicitudes || [])
    .filter((s) => s.estado === 'PENDIENTE_ADMIN')
    .sort((a, b) => new Date(b.fechaSolicitud).getTime() - new Date(a.fechaSolicitud).getTime());

  // Incidencias activas
  const incidenciasActivas = (incidencias || []).filter(
    (i) =>
      i.estado === 'COMUNICADA_PENDIENTE_COBERTURA' ||
      i.estado === 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN'
  );

  const [procesandoAccionId, setProcesandoAccionId] = useState<string | null>(null);

  // Acciones rápidas sobre Solicitud de Cambio (soporte nativo para U.G. y U.S.)
  const handleAprobarCambio = async (sol: SolicitudCambio) => {
    if (procesandoAccionId) return;
    setProcesandoAccionId(sol.id);
    try {
      const sUnidad = getUnidadSolicitud(sol);
      const personalCompleto = todasLasPersonas && todasLasPersonas.length > 0 ? todasLasPersonas : personas;

      // Cargar cuadrante y servicios específicos de la unidad de la solicitud
      const cList = await getCuadrantes({ tipoServicio: sUnidad });
      const cMatch =
        cList.find((c) => c.id === sol.cuadranteId && c.fechaInicio <= sol.fechaServicio && c.fechaFin >= sol.fechaServicio) ||
        cList.find((c) => c.fechaInicio <= sol.fechaServicio && c.fechaFin >= sol.fechaServicio && c.estado === 'CONFIRMADO') ||
        cList.find((c) => c.fechaInicio <= sol.fechaServicio && c.fechaFin >= sol.fechaServicio);
      let targetCuadranteId = cMatch?.id || sol.cuadranteId;
      if (!targetCuadranteId) {
        const cActivo = cList.find((c) => c.estado === 'CONFIRMADO' || c.estado === 'SIMULACION') || cList[0];
        targetCuadranteId = cActivo?.id;
      }
      if (targetCuadranteId) {
        sol.cuadranteId = targetCuadranteId;
      }

      const unidadActivoCoincide = (cuadranteActivo?.tipoServicio || 'GUARDIA') === sUnidad;
      let srvs = (unidadActivoCoincide && targetCuadranteId === cuadranteActivo?.id) ? servicios : [];
      if (targetCuadranteId && (!srvs || srvs.length === 0)) {
        srvs = await getServiciosByCuadranteId(targetCuadranteId);
      }

      const res = await aprobarSolicitudAdmin({
        solicitud: sol,
        adminInfo,
        cuadranteId: targetCuadranteId || cuadranteActivo?.id || 'cuadrante-principal',
        servicios: srvs,
        personas: personalCompleto,
      });

      if (res.success) {
        await cargarDatosOperativos();
        if (onRefreshPersonal) await onRefreshPersonal();
        setModalSolicitudAdmin({
          ...sol,
          estado: 'APROBADA_ADMIN',
          documentoFirmadoId: res.documentoId,
        });
      } else {
        alert(`No se pudo autorizar: ${res.message}`);
      }
    } catch (err: any) {
      alert(`Error inesperado al autorizar: ${err?.message || err}`);
    } finally {
      setProcesandoAccionId(null);
    }
  };

  const handleRechazarCambio = async (sol: SolicitudCambio) => {
    if (procesandoAccionId) return;
    const motivo = prompt('Motivo del rechazo de la solicitud:') || 'Denegado por necesidades del servicio';
    if (!motivo) return;
    setProcesandoAccionId(sol.id);
    try {
      const personalCompleto = todasLasPersonas && todasLasPersonas.length > 0 ? todasLasPersonas : personas;
      const res = await rechazarSolicitudAdmin({
        solicitud: sol,
        adminInfo,
        motivoRechazo: motivo,
        personas: personalCompleto,
      });
      alert(res.message);
      await cargarDatosOperativos();
      if (onRefreshPersonal) await onRefreshPersonal();
    } catch (err: any) {
      alert(`Error inesperado al rechazar: ${err?.message || err}`);
    } finally {
      setProcesandoAccionId(null);
    }
  };

  // Ratificar cobertura
  const handleRatificarCobertura = async (inc: IncidenciaAusencia) => {
    if (!cuadranteActivo) return;
    const res = await ratificarCoberturaAdmin({
      incidencia: inc,
      adminInfo,
      cuadranteId: cuadranteActivo.id,
      servicios,
    });
    alert(res.message);
    cargarDatosOperativos();
  };

  // Ausencias U.S. pendientes de resolución
  const ausenciasUSPendientes = (solicitudesUS || []).filter(
    (s) => s.estado === 'PENDIENTE_ADMIN'
  );

  const handleAprobarAusenciaUS = async (sol: SolicitudAusenciaUS) => {
    const res = await resolverSolicitudAusenciaUS({
      solicitudId: sol.id,
      aprobada: true,
      adminInfo,
    });
    if (res.success) {
      await cargarDatosOperativos();
    } else {
      alert(`No se pudo autorizar el permiso: ${res.message}`);
    }
  };

  const handleRechazarAusenciaUS = async (sol: SolicitudAusenciaUS) => {
    const motivo =
      prompt('Motivo de denegación del permiso U.S.:') ||
      'Denegado por necesidades del servicio';
    const res = await resolverSolicitudAusenciaUS({
      solicitudId: sol.id,
      aprobada: false,
      motivoRechazo: motivo,
      adminInfo,
    });
    alert(res.message);
    await cargarDatosOperativos();
  };

  return (
    <div id="admin-dashboard-page" className="space-y-6">
      {/* Top Banner: Dynamic Group Composition Notice */}
      <div className="flex flex-col gap-4 rounded-3xl border border-slate-200 bg-gradient-to-r from-slate-900 via-slate-800 to-slate-900 p-6 text-white shadow-xl dark:border-slate-800 sm:flex-row sm:items-center sm:justify-between">
        <div className="space-y-1.5">
          <div className="flex items-center gap-2">
            <span className="rounded-full bg-emerald-500/20 border border-emerald-500/30 px-2.5 py-0.5 text-[11px] font-bold tracking-wider text-emerald-300 uppercase">
              {NOMBRE_GRUPO_UG} — Ciclo Operativo {cuadranteActivo?.nombre || '2026 - 2027'}
            </span>
            <span className="text-xs text-slate-400">
              Gestión Dinámica de Rotación
            </span>
          </div>
          <h2 className="text-2xl font-black tracking-tight sm:text-3xl">
            {stats.personalActivo} Personas Activas ({NOMBRE_GRUPO_UG})
          </h2>
          <div className="flex flex-wrap items-center gap-3 text-xs text-slate-300">
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-2.5 py-1 font-bold text-blue-300">
              <span className="h-2 w-2 rounded-full bg-blue-400" />
              {stats.rol1Activos} ROL 1
            </span>
            <span className="inline-flex items-center gap-1.5 rounded-lg bg-white/10 px-2.5 py-1 font-bold text-emerald-300">
              <span className="h-2 w-2 rounded-full bg-emerald-400" />
              {stats.rol2Activos} ROL 2
            </span>
            <span className="text-slate-400">
              • Turnos 24h (2 ROL 1 + 2 ROL 2 titulares | 1 ROL 1 + 1 ROL 2 imaginaria)
            </span>
          </div>
        </div>

        {/* Action buttons */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            onClick={() => setIsRotacionModalOpen(true)}
            className="flex items-center gap-1.5 rounded-xl bg-indigo-600 px-3.5 py-2 text-xs font-bold text-white shadow-md hover:bg-indigo-700 transition cursor-pointer"
          >
            <ListOrdered className="h-4 w-4" />
            <span>Orden Rotación</span>
          </button>

          <button
            onClick={() => setIsNuevoCicloModalOpen(true)}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white shadow-md hover:bg-emerald-700 transition cursor-pointer"
          >
            <CalendarPlus className="h-4 w-4" />
            <span>Nuevo Ciclo</span>
          </button>

          <button
            onClick={() => setIsAdminAusenciasUSOpen(true)}
            className="flex items-center gap-1.5 rounded-xl bg-teal-600 px-3.5 py-2 text-xs font-bold text-white shadow-md hover:bg-teal-700 transition cursor-pointer relative"
            title="Gestión y Asignación de Permisos de la Unidad U.S."
          >
            <Palmtree className="h-4 w-4" />
            <span>Permisos U.S.</span>
            {ausenciasUSPendientes.length > 0 && (
              <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-amber-400 text-slate-900 text-[10px] font-black animate-pulse">
                {ausenciasUSPendientes.length}
              </span>
            )}
          </button>

          <button
            onClick={() => onSelectTab('cuadrantes')}
            className="flex items-center gap-1.5 rounded-xl bg-white/10 px-3.5 py-2 text-xs font-bold text-white border border-white/20 hover:bg-white/20 transition cursor-pointer"
          >
            <Calendar className="h-4 w-4" />
            <span>Ver Cuadrante</span>
          </button>

          <button
            onClick={() => onSelectTab('documentos')}
            className="flex items-center gap-1.5 rounded-xl bg-emerald-500/20 px-3.5 py-2 text-xs font-bold text-emerald-200 border border-emerald-500/30 hover:bg-emerald-500/30 transition cursor-pointer"
          >
            <FileText className="h-4 w-4" />
            <span>Registro de Cambios</span>
          </button>

          <button
            id="btn-dashboard-respaldos"
            onClick={() => onSelectTab('backups')}
            className="flex items-center gap-1.5 rounded-xl bg-amber-500/20 px-3.5 py-2 text-xs font-bold text-amber-200 border border-amber-500/30 hover:bg-amber-500/30 transition cursor-pointer"
            title="Copias de respaldo y restauración integral"
          >
            <Database className="h-4 w-4" />
            <span>Respaldos & Retorno</span>
          </button>
        </div>
      </div>

      {/* BANNER / ACCESO DIRECTO A GESTIÓN DE PERMISOS U.S. */}
      <div className="rounded-3xl border border-teal-200 bg-teal-50/60 p-5 shadow-sm dark:border-teal-900/60 dark:bg-teal-950/30 flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div className="flex items-center gap-3">
          <div className="p-2.5 bg-teal-600 text-white rounded-2xl shadow-sm">
            <Palmtree className="w-6 h-6" />
          </div>
          <div>
            <div className="flex items-center gap-2">
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Permisos y Ausencias — Unidad U.S.
              </h3>
              {ausenciasUSPendientes.length > 0 ? (
                <span className="px-2.5 py-0.5 rounded-full text-[10px] font-black bg-amber-500 text-white animate-pulse shadow-xs">
                  {ausenciasUSPendientes.length} Pendiente{ausenciasUSPendientes.length > 1 ? 's' : ''} de Aprobación
                </span>
              ) : (
                <span className="px-2 py-0.5 rounded-full text-[10px] font-bold bg-teal-100 text-teal-800 dark:bg-teal-900/60 dark:text-teal-300">
                  Al día
                </span>
              )}
            </div>
            <p className="text-xs text-slate-600 dark:text-slate-400 mt-0.5">
              Control de cupos diarios, saldos (Vacaciones, A.P., Permisos) y asignación directa por la Administración sin requerir solicitud previa.
            </p>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full md:w-auto">
          <button
            type="button"
            onClick={() => setIsAdminAusenciasUSOpen(true)}
            className="flex-1 md:flex-initial flex items-center justify-center gap-2 rounded-xl bg-teal-600 hover:bg-teal-700 text-white px-4 py-2.5 text-xs font-black shadow transition cursor-pointer"
          >
            <Palmtree className="w-4 h-4" />
            <span>Gestionar Permisos & Bolsas U.S.</span>
          </button>
        </div>
      </div>

      {/* ACCIONES PENDIENTES DE APROBACIÓN */}
      <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 space-y-4">
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300 rounded-xl">
              <ShieldAlert className="w-5 h-5" />
            </div>
            <div>
              <h3 className="text-sm font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Panel de Acciones Pendientes de Aprobación
              </h3>
              <p className="text-xs text-slate-500">
                Resolución de solicitudes de cambio y permutas (U.G. y U.S.), incidencias de guardia y permisos de servicio (U.S.)
              </p>
            </div>
          </div>
          <span
            className={`px-3 py-1 rounded-full text-xs font-black ${
              solicitudesPendientesAdmin.length + incidenciasActivas.length + ausenciasUSPendientes.length > 0
                ? 'bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-300'
                : 'bg-emerald-100 text-emerald-900 dark:bg-emerald-950 dark:text-emerald-300'
            }`}
          >
            {solicitudesPendientesAdmin.length + incidenciasActivas.length + ausenciasUSPendientes.length} Pendientes
          </span>
        </div>

        {solicitudesPendientesAdmin.length === 0 && incidenciasActivas.length === 0 && ausenciasUSPendientes.length === 0 ? (
          <div className="text-center py-6 text-slate-400 text-xs flex items-center justify-center gap-2">
            <CheckCircle className="w-4 h-4 text-emerald-500" />
            Todo al día. No hay solicitudes ni incidencias pendientes de resolución.
          </div>
        ) : (
          <div className="space-y-4">
            {/* Solicitudes de Permisos / Ausencias U.S. */}
            {ausenciasUSPendientes.map((aus) => {
              const tipoLabel =
                aus.tipoAusencia === 'VACACIONES'
                  ? 'Vacaciones'
                  : aus.tipoAusencia === 'PERMISO'
                  ? 'Permiso'
                  : 'Asuntos Propios (A.P.)';
              return (
                <div
                  key={aus.id}
                  className="p-4 rounded-2xl border border-teal-400 bg-teal-50/80 dark:bg-teal-950/40 dark:border-teal-700/80 flex flex-col gap-3 shadow-xs"
                >
                  <div className="flex flex-col md:flex-row md:items-center justify-between gap-2 border-b border-teal-200/60 dark:border-teal-800/60 pb-2.5">
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className="px-2 py-0.5 bg-teal-700 text-white rounded text-[10px] font-bold flex items-center gap-1">
                        <Palmtree className="w-3 h-3" />
                        PERMISO U.S.
                      </span>
                      <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                        {tipoLabel} — {aus.personaNombre}
                      </h4>
                      <span className="text-[11px] font-black px-2.5 py-0.5 rounded-full bg-amber-200 text-amber-900 dark:bg-amber-900/80 dark:text-amber-200">
                        ★ SOLICITUD DE USUARIO — PENDIENTE RESOLUCIÓN ADMINISTRATIVA
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-500 font-mono">
                      Solicitado:{' '}
                      {new Date(aus.fechaSolicitud).toLocaleString('es-ES', {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      })}
                    </span>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className="p-2.5 rounded-xl bg-white/70 dark:bg-slate-900/70 border border-teal-200/50 dark:border-slate-800 space-y-1">
                      <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                        Usuario Solicitante (U.S.)
                      </p>
                      <p className="text-slate-900 dark:text-white font-bold text-sm">
                        {aus.personaNombre}
                      </p>
                      {aus.motivo && (
                        <p className="text-xs text-slate-600 dark:text-slate-400 italic">
                          "{aus.motivo}"
                        </p>
                      )}
                    </div>
                    <div className="p-2.5 rounded-xl bg-white/70 dark:bg-slate-900/70 border border-teal-200/50 dark:border-slate-800 space-y-1">
                      <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                        Período y Días Afectados
                      </p>
                      <p className="text-slate-900 dark:text-white font-bold text-sm">
                        {aus.fechaInicio} al {aus.fechaFin} ({aus.fechasAfectadas.length} días)
                      </p>
                      <p className="text-[11px] text-teal-700 dark:text-teal-300">
                        Días: {aus.fechasAfectadas.slice(0, 5).join(', ')}
                        {aus.fechasAfectadas.length > 5 ? ` y ${aus.fechasAfectadas.length - 5} más` : ''}
                      </p>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-end gap-2 pt-1">
                    <button
                      type="button"
                      onClick={() => setIsAdminAusenciasUSOpen(true)}
                      className="px-3 py-1.5 rounded-xl border border-teal-300 bg-white text-teal-800 hover:bg-teal-50 dark:border-teal-800 dark:bg-slate-800 dark:text-teal-300 text-xs font-bold transition cursor-pointer"
                    >
                      Ver Saldos y Cupos
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRechazarAusenciaUS(aus)}
                      className="px-3 py-1.5 rounded-xl bg-rose-600 text-white hover:bg-rose-700 text-xs font-bold transition cursor-pointer"
                    >
                      Denegar
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAprobarAusenciaUS(aus)}
                      className="px-3.5 py-1.5 rounded-xl bg-emerald-600 text-white hover:bg-emerald-700 text-xs font-bold transition cursor-pointer flex items-center gap-1.5 shadow-sm"
                    >
                      <CheckCircle className="w-3.5 h-3.5" />
                      Autorizar Permiso
                    </button>
                  </div>
                </div>
              );
            })}
            {/* Solicitudes de Cambio y Permuta (U.G. y U.S.) */}
            {solicitudesPendientesAdmin.map((sol, index) => {
              const unidadSol = getUnidadSolicitud(sol);
              const esUS = unidadSol === 'US';
              const turnoSolTexto = getDescripcionTurnoSolicitud(sol, false);
              const turnoDevTexto = sol.servicioDevolucionFecha ? getDescripcionTurnoSolicitud(sol, true) : null;

              return (
                <div
                  key={sol.id || `sol-${sol.fechaServicio || index}-${index}`}
                  className={`p-4 rounded-2xl border flex flex-col gap-3 shadow-xs ${
                    esUS
                      ? 'border-teal-400 bg-teal-50/70 dark:bg-teal-950/30 dark:border-teal-800'
                      : 'border-amber-400 bg-amber-50/80 dark:bg-amber-950/40 dark:border-amber-700/80'
                  }`}
                >
                  <div className={`flex flex-col md:flex-row md:items-center justify-between gap-2 border-b pb-2.5 ${
                    esUS ? 'border-teal-200/60 dark:border-teal-800/60' : 'border-amber-200/60 dark:border-amber-800/60'
                  }`}>
                    <div className="flex items-center gap-2 flex-wrap">
                      <span className={`px-2 py-0.5 text-white rounded text-[10px] font-bold flex items-center gap-1 ${
                        esUS ? 'bg-teal-700' : sol.tipoCambio === 'PATRULLA' ? 'bg-indigo-700' : 'bg-blue-700'
                      }`}>
                        <Shield className="w-3 h-3" />
                        {esUS
                          ? 'PERMUTA U.S. (12h/24h)'
                          : sol.tipoCambio === 'PATRULLA'
                          ? 'PATRULLA U.G. (0h)'
                          : sol.tipoCambio === 'IMAGINARIA'
                          ? 'IMAGINARIA U.G. (24h)'
                          : 'GUARDIA U.G. (24h)'}
                      </span>
                      <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                        {esUS
                          ? `Turno U.S. del ${sol.fechaServicio}`
                          : sol.tipoCambio === 'PATRULLA'
                          ? `Patrulla #${String(sol.patrullaNumero || 0).padStart(3, '0')} del ${sol.fechaServicio}`
                          : `Guardia del ${sol.fechaServicio}`}
                      </h4>
                      <span className="text-[11px] font-black px-2.5 py-0.5 rounded-full bg-amber-200 text-amber-900 dark:bg-amber-900/80 dark:text-amber-200">
                        ★ ACEPTADA POR COMPAÑERO — PENDIENTE AUTORIZACIÓN ADMIN
                      </span>
                    </div>
                    <span className="text-[10px] text-slate-500 font-mono">
                      Solicitud: {new Date(sol.fechaSolicitud).toLocaleString('es-ES', { dateStyle: 'short', timeStyle: 'short' })}
                    </span>
                  </div>

                  {/* Resumen detallado del intercambio */}
                  <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
                    <div className={`p-2.5 rounded-xl bg-white/70 dark:bg-slate-900/70 border space-y-1 ${
                      esUS ? 'border-teal-200/50 dark:border-slate-800' : 'border-amber-200/50 dark:border-slate-800'
                    }`}>
                      <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                        1. Usuario Solicitante ({esUS ? 'U.S.' : getRolUG(sol.solicitanteEmpleo)})
                      </p>
                      <p className="text-slate-900 dark:text-white font-bold">
                        {esUS ? sol.solicitanteNombre : formatUsuarioUG(sol.solicitanteNombre, sol.solicitanteEmpleo)}
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300">
                        {sol.tipoCambio === 'PATRULLA' ? 'Patrulla a ceder:' : 'Servicio a transferir:'}{' '}
                        <strong>{sol.fechaServicio}</strong> ({turnoSolTexto})
                      </p>
                    </div>

                    <div className={`p-2.5 rounded-xl bg-white/70 dark:bg-slate-900/70 border space-y-1 ${
                      esUS ? 'border-teal-200/50 dark:border-slate-800' : 'border-amber-200/50 dark:border-slate-800'
                    }`}>
                      <p className="text-[11px] font-bold text-slate-500 uppercase tracking-wide">
                        2. Compañero Destinatario ({esUS ? 'U.S.' : getRolUG(sol.destinatarioEmpleo)})
                      </p>
                      <p className="text-slate-900 dark:text-white font-bold">
                        {esUS ? sol.destinatarioNombre : formatUsuarioUG(sol.destinatarioNombre, sol.destinatarioEmpleo)}
                      </p>
                      <p className="text-[11px] text-slate-600 dark:text-slate-300">
                        {sol.tipoCambio === 'PATRULLA' ? (
                          <>Asume la patrulla del <strong>{sol.fechaServicio}</strong> (Cambio individual, 0h)</>
                        ) : sol.servicioDevolucionFecha ? (
                          <>Ofrece a cambio: <strong>{sol.servicioDevolucionFecha}</strong> ({turnoDevTexto})</>
                        ) : (
                          <>Asume el servicio del <strong>{sol.fechaServicio}</strong> (Sin devolución fijada)</>
                        )}
                      </p>
                    </div>
                  </div>

                  {sol.motivo && (
                    <p className="text-[11px] text-slate-600 dark:text-slate-300 bg-white/40 dark:bg-slate-900/40 px-3 py-1.5 rounded-lg italic">
                      Motivo alegado: "{sol.motivo}"
                    </p>
                  )}

                  <div className={`flex items-center justify-end gap-2 pt-1 border-t ${
                    esUS ? 'border-teal-200/40 dark:border-teal-800/40' : 'border-amber-200/40 dark:border-amber-800/40'
                  }`}>
                    <button
                      onClick={() => setModalSolicitudAdmin(sol)}
                      disabled={procesandoAccionId === sol.id}
                      className="px-3.5 py-2 bg-blue-600 hover:bg-blue-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl transition flex items-center gap-1 cursor-pointer shadow-xs"
                    >
                      <FileText className="w-3.5 h-3.5" />
                      Revisar y Resolver
                    </button>
                    <button
                      onClick={() => handleAprobarCambio(sol)}
                      disabled={procesandoAccionId === sol.id}
                      className="px-3.5 py-2 bg-emerald-600 hover:bg-emerald-700 disabled:opacity-50 text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-1 cursor-pointer"
                    >
                      <CheckCircle className="w-3.5 h-3.5" />
                      {procesandoAccionId === sol.id ? 'Autorizando...' : 'Autorizar y Aplicar'}
                    </button>
                    <button
                      onClick={() => handleRechazarCambio(sol)}
                      disabled={procesandoAccionId === sol.id}
                      className="px-3.5 py-2 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300 hover:bg-slate-100 disabled:opacity-50 text-xs font-bold rounded-xl transition flex items-center gap-1 cursor-pointer"
                    >
                      <XCircle className="w-3.5 h-3.5" />
                      Rechazar
                    </button>
                  </div>
                </div>
              );
            })}

            {/* Incidencias de Ausencia */}
            {incidenciasActivas.map((inc, index) => (
              <div
                key={inc.id || `inc-${inc.fechaServicio || index}-${index}`}
                className="p-4 rounded-2xl border border-red-200 bg-red-50/40 dark:bg-red-950/20 dark:border-red-900/50 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
              >
                <div className="space-y-1">
                  <div className="flex items-center gap-2">
                    <span className="px-2 py-0.5 bg-red-600 text-white rounded text-[10px] font-bold">
                      AUSENCIA / COBERTURA
                    </span>
                    <h4 className="text-xs font-bold text-slate-900 dark:text-white">
                      Guardia del {inc.fechaServicio} ({getRolUG(inc.puesto)})
                    </h4>
                    <span className="text-xs text-red-800 dark:text-red-300 font-semibold">
                      [{inc.estado}]
                    </span>
                  </div>
                  <p className="text-xs text-slate-700 dark:text-slate-300">
                    Titular ausente: <strong>{formatUsuarioUG(inc.titularNombre, inc.puesto)}</strong> • Cobertura: <strong>{inc.imaginariaAceptanteNombre ? formatUsuarioUG(inc.imaginariaAceptanteNombre, inc.puesto) : 'Pendiente'}</strong>
                  </p>
                  <p className="text-[11px] text-slate-500">
                    Tipo: {inc.tipoAusencia} • Hora comunicación: {inc.horaExactaComunicacion || (inc.fechaComunicacion ? new Date(inc.fechaComunicacion).toLocaleTimeString('es-ES') : 'N/A')}
                  </p>
                  {inc.alertaMasDeDosServicios && (
                    <p className="text-[11px] text-amber-800 dark:text-amber-300 font-bold bg-amber-100 dark:bg-amber-950/60 p-1.5 rounded-lg">
                      ⚠️ ALERTA: Afecta a {inc.serviciosAfectadosCount || '> 2'} servicios. Sigue cubierto por imaginarias.
                    </p>
                  )}
                </div>

                {inc.estado === 'COBERTURA_ACEPTADA_PENDIENTE_ADMIN' && (
                  <button
                    onClick={() => handleRatificarCobertura(inc)}
                    className="px-3.5 py-1.5 bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold rounded-xl shadow-xs transition flex items-center gap-1 self-end sm:self-auto cursor-pointer"
                  >
                    <CheckCircle className="w-3.5 h-3.5" />
                    Ratificar Cobertura
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>

      {/* SERVICIO DE HOY Y SERVICIO DE MAÑANA (24 Horas: 09:00 a 09:00) */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        {/* Servicio de Hoy */}
        <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900 space-y-3">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
            <div className="flex items-center gap-2">
              <span className="w-2.5 h-2.5 rounded-full bg-emerald-500 animate-pulse" />
              <h3 className="text-xs font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Servicio de Guardia de Hoy ({hoyStr})
              </h3>
            </div>
            <span className="text-[11px] font-bold text-slate-500">09:00 h a 09:00 h</span>
          </div>

          {servicioHoy ? (
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2.5 bg-blue-50/60 dark:bg-blue-950/20 rounded-xl border border-blue-100 dark:border-blue-900">
                <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 block">ROL 1 (Titular 1):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.titulares.rol1[0]?.personaIdReal), 'ROL 1')}
                </span>
              </div>
              <div className="p-2.5 bg-blue-50/60 dark:bg-blue-950/20 rounded-xl border border-blue-100 dark:border-blue-900">
                <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 block">ROL 1 (Titular 2):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.titulares.rol1[1]?.personaIdReal), 'ROL 1')}
                </span>
              </div>
              <div className="p-2.5 bg-emerald-50/60 dark:bg-emerald-950/20 rounded-xl border border-emerald-100 dark:border-emerald-900">
                <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 block">ROL 2 (Titular 1):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.titulares.rol2[0]?.personaIdReal), 'ROL 2')}
                </span>
              </div>
              <div className="p-2.5 bg-emerald-50/60 dark:bg-emerald-950/20 rounded-xl border border-emerald-100 dark:border-emerald-900">
                <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 block">ROL 2 (Titular 2):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.titulares.rol2[1]?.personaIdReal), 'ROL 2')}
                </span>
              </div>
              <div className="col-span-2 p-2 bg-amber-50/60 dark:bg-amber-950/20 rounded-xl border border-amber-100 dark:border-amber-900 flex justify-between text-[11px]">
                <span>
                  <strong>Imaginaria (ROL 1):</strong> {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.imaginarias.rol1.personaIdReal), 'ROL 1')}
                </span>
                <span>
                  <strong>Imaginaria (ROL 2):</strong> {formatUsuarioUG(personas.find((p) => p.id === servicioHoy.imaginarias.rol2.personaIdReal), 'ROL 2')}
                </span>
              </div>
            </div>
          ) : (
            <div className="text-center py-4 text-xs text-slate-400">
              No hay guardia programada hoy en el cuadrante.
            </div>
          )}
        </div>

        {/* Servicio de Mañana */}
        <div className="rounded-3xl border border-slate-200 bg-white p-5 shadow-sm dark:border-slate-800 dark:bg-slate-900 space-y-3">
          <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-2.5">
            <div className="flex items-center gap-2">
              <Clock className="w-4 h-4 text-blue-500" />
              <h3 className="text-xs font-black text-slate-900 dark:text-white uppercase tracking-wider">
                Servicio de Guardia de Mañana ({mananaStr})
              </h3>
            </div>
            <span className="text-[11px] font-bold text-slate-500">09:00 h a 09:00 h</span>
          </div>

          {servicioManana ? (
            <div className="grid grid-cols-2 gap-2 text-xs">
              <div className="p-2.5 bg-blue-50/60 dark:bg-blue-950/20 rounded-xl border border-blue-100 dark:border-blue-900">
                <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 block">ROL 1 (Titular 1):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioManana.titulares.rol1[0]?.personaIdReal), 'ROL 1')}
                </span>
              </div>
              <div className="p-2.5 bg-blue-50/60 dark:bg-blue-950/20 rounded-xl border border-blue-100 dark:border-blue-900">
                <span className="text-[10px] font-bold text-blue-700 dark:text-blue-300 block">ROL 1 (Titular 2):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioManana.titulares.rol1[1]?.personaIdReal), 'ROL 1')}
                </span>
              </div>
              <div className="p-2.5 bg-emerald-50/60 dark:bg-emerald-950/20 rounded-xl border border-emerald-100 dark:border-emerald-900">
                <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 block">ROL 2 (Titular 1):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioManana.titulares.rol2[0]?.personaIdReal), 'ROL 2')}
                </span>
              </div>
              <div className="p-2.5 bg-emerald-50/60 dark:bg-emerald-950/20 rounded-xl border border-emerald-100 dark:border-emerald-900">
                <span className="text-[10px] font-bold text-emerald-700 dark:text-emerald-300 block">ROL 2 (Titular 2):</span>
                <span className="font-semibold text-slate-900 dark:text-white">
                  {formatUsuarioUG(personas.find((p) => p.id === servicioManana.titulares.rol2[1]?.personaIdReal), 'ROL 2')}
                </span>
              </div>
              <div className="col-span-2 p-2 bg-amber-50/60 dark:bg-amber-950/20 rounded-xl border border-amber-100 dark:border-amber-900 flex justify-between text-[11px]">
                <span>
                  <strong>Imaginaria (ROL 1):</strong> {formatUsuarioUG(personas.find((p) => p.id === servicioManana.imaginarias.rol1.personaIdReal), 'ROL 1')}
                </span>
                <span>
                  <strong>Imaginaria (ROL 2):</strong> {formatUsuarioUG(personas.find((p) => p.id === servicioManana.imaginarias.rol2.personaIdReal), 'ROL 2')}
                </span>
              </div>
            </div>
          ) : (
            <div className="text-center py-4 text-xs text-slate-400">
              No hay guardia programada mañana en el cuadrante.
            </div>
          )}
        </div>
      </div>

      {/* Grid de Tarjetas de Métricas */}
      <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          id="stat-personal-activo"
          title="Personal Activo U.G."
          value={stats.personalActivo}
          subtitle="Plantilla operativa actual"
          icon={<Users className="h-5 w-5 text-blue-600" />}
          variant="accent"
        />

        <StatCard
          id="stat-rol1-activos"
          title="Usuarios de Rol 1"
          value={stats.rol1Activos}
          subtitle="Titulares e imaginarias"
          icon={<Shield className="h-5 w-5 text-amber-600" />}
          variant="amber"
        />

        <StatCard
          id="stat-rol2-activos"
          title="Usuarios de Rol 2"
          value={stats.rol2Activos}
          subtitle="Titulares e imaginarias"
          icon={<Shield className="h-5 w-5 text-emerald-600" />}
          variant="emerald"
        />

        <StatCard
          id="stat-cuentas-activas"
          title="Cuentas de Acceso"
          value={stats.cuentasActivas}
          subtitle={`${stats.cuentasPendientes} pendientes • ${stats.cuentasDesactivadas} desc.`}
          icon={<KeyRound className="h-5 w-5 text-purple-600" />}
          variant="purple"
        />
      </div>

      {/* Registro de Auditoría Reciente */}
      <div className="rounded-3xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900 space-y-4">
        <div className="flex items-center justify-between border-b border-slate-100 dark:border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Activity className="h-4 w-4 text-slate-500" />
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              Trazabilidad y Registro de Auditoría Reciente ({NOMBRE_GRUPO_UG})
            </h3>
          </div>
          <button
            onClick={() => onSelectTab('historial')}
            className="flex items-center gap-1 text-xs font-semibold text-blue-600 hover:text-blue-700 dark:text-blue-400 cursor-pointer"
          >
            <span>Ver todo el historial</span>
            <ArrowRight className="h-3.5 w-3.5" />
          </button>
        </div>

        {recentLogs.length === 0 ? (
          <p className="text-center py-6 text-xs text-slate-400">
            No hay registros de auditoría recientes.
          </p>
        ) : (
          <div className="space-y-2">
            {recentLogs.slice(0, 5).map((log, index) => {
              const accionInfo = formatAccionAudit(log.accion);
              return (
                <div
                  key={log.id || `audit-log-${log.timestamp || index}-${index}`}
                  className="flex items-start justify-between rounded-xl bg-slate-50 p-3 text-xs dark:bg-slate-800/40"
                >
                  <div className="space-y-1">
                    <div className="flex items-center gap-2">
                      <span
                        className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[10px] font-bold ${accionInfo.badgeColor}`}
                      >
                        {accionInfo.label}
                      </span>
                      <span className="text-slate-400">• por {log.adminNombre}</span>
                    </div>
                    <p className="text-slate-600 dark:text-slate-300">{log.detalles}</p>
                  </div>
                  <span className="text-[10px] text-slate-400 font-mono whitespace-nowrap">
                    {formatFecha(log.timestamp)}
                  </span>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Modales de Orden de Rotación y Nuevo Ciclo */}
      <OrdenRotacionModal
        isOpen={isRotacionModalOpen}
        onClose={() => setIsRotacionModalOpen(false)}
        personas={personas}
        adminInfo={adminInfo}
        cicloNombre={cuadranteActivo?.nombre}
        onSaved={async () => {
          if (onRefreshPersonal) await onRefreshPersonal();
          cargarDatosOperativos();
        }}
      />

      <NuevoCicloModal
        isOpen={isNuevoCicloModalOpen}
        onClose={() => setIsNuevoCicloModalOpen(false)}
        personasActuales={personas}
        adminInfo={adminInfo}
        onCicloCompletado={async () => {
          if (onRefreshPersonal) await onRefreshPersonal();
          cargarDatosOperativos();
        }}
      />

      {/* Modal de Detalle de Aprobación de Cambio de Servicio */}
      <DetalleAprobacionCambioModal
        isOpen={!!modalSolicitudAdmin}
        onClose={() => setModalSolicitudAdmin(null)}
        solicitud={modalSolicitudAdmin}
        adminInfo={adminInfo}
        servicios={modalSolicitudAdmin && getUnidadSolicitud(modalSolicitudAdmin) === 'GUARDIA' ? servicios : undefined}
        personas={todasLasPersonas && todasLasPersonas.length > 0 ? todasLasPersonas : personas}
        onResolved={async () => {
          setModalSolicitudAdmin(null);
          await cargarDatosOperativos();
          if (onRefreshPersonal) await onRefreshPersonal();
        }}
      />

      {/* Modal de Gestión Administrativa de Ausencias y Permisos U.S. */}
      {isAdminAusenciasUSOpen && (
        <AdminAusenciasUSModal
          personasUS={(todasLasPersonas && todasLasPersonas.length > 0 ? todasLasPersonas : personas).filter(
            (p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === 'US'
          )}
          adminInfo={adminInfo}
          onClose={() => setIsAdminAusenciasUSOpen(false)}
          onUpdate={cargarDatosOperativos}
        />
      )}
    </div>
  );
};
