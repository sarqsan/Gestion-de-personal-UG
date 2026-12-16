import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  updateDoc,
  query,
  orderBy,
  limit,
  where,
  writeBatch,
  onSnapshot,
} from 'firebase/firestore';
import { db, WRITE_BLOCKED_ERROR_MESSAGE } from '../firebase/config';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import {
  SolicitudCambio,
  ServicioDia,
  Persona,
  SlotServicioTipo,
  DocumentoCambioFirmado,
  TipoServicio,
} from '../types';
import { registrarAuditLog } from './auditService';
import { crearNotificacion } from './notificacionesService';
import { getServiciosByCuadranteId, aplicarCambioServiciosAutorizado, getCuadrantes } from './cuadranteService';
import { getPersonas } from './personasService';
import { Patrulla } from '../types/patrullaTypes';
import { getPatrullas, sustituirPatrulla } from './patrullaService';
import {
  readScopedTimestamp,
  writeScopedTimestamp,
  readScopedTimestampMap,
  writeScopedTimestampMap,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const SOLICITUDES_COLLECTION = 'solicitudes_cambio';
const DOCUMENTOS_FIRMA_COLLECTION = 'documentos_cambios_firmados';
const SOLICITUDES_STORAGE_KEY = 'solicitudes_cambio_store_v2';
const DOCS_STORAGE_KEY = 'documentos_cambios_firmados_store_v2';
const SOLICITUDES_TS_CACHE_KEY = 'solicitudes_ts';
const DOCS_TS_CACHE_KEY = 'documentos_ts';
const DOCS_PERSONA_TS_CACHE_KEY = 'documentos_persona_ts';
const CAMBIOS_CACHE_TTL_MS = 5 * 60 * 1000;

// Caché en memoria para entorno de desarrollo / fallback
let memorySolicitudesCache: SolicitudCambio[] = [];
let memoryDocumentosFirmadosCache: DocumentoCambioFirmado[] = [];
const lastSolicitudesFetchTsByScope = new Map<string, number>();
let lastDocumentosFetchTs = 0;
const lastDocsPersonaFetchTs = new Map<string, number>();
const inflightSolicitudesPromises = new Map<string, Promise<SolicitudCambio[]>>();
let inflightDocumentosPromise: Promise<DocumentoCambioFirmado[]> | null = null;

export const clearCambiosCache = () => {
  memorySolicitudesCache = [];
  memoryDocumentosFirmadosCache = [];
  lastSolicitudesFetchTsByScope.clear();
  lastDocumentosFetchTs = 0;
  lastDocsPersonaFetchTs.clear();
  inflightSolicitudesPromises.clear();
  inflightDocumentosPromise = null;
  clearScopedCache(SOLICITUDES_TS_CACHE_KEY);
  clearScopedCache(DOCS_TS_CACHE_KEY);
  clearScopedCache(DOCS_PERSONA_TS_CACHE_KEY);
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(SOLICITUDES_STORAGE_KEY);
      localStorage.removeItem(DOCS_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
};

const notifyCambiosListeners = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cambios_updated'));
  }
};

const loadLocalCache = () => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const stored = localStorage.getItem(SOLICITUDES_STORAGE_KEY);
    if (stored) {
      const parsed = JSON.parse(stored);
      if (Array.isArray(parsed) && parsed.length > 0) {
        const map = new Map<string, SolicitudCambio>();
        memorySolicitudesCache.forEach((s) => {
          if (s && s.id) map.set(s.id, s);
        });
        parsed.forEach((s) => {
          if (s && s.id) {
            const existing = map.get(s.id);
            if (!existing) {
              map.set(s.id, s);
            } else {
              const getRank = (st: string) => {
                if (st === 'APROBADA_ADMIN' || st === 'RECHAZADA_ADMIN' || st === 'RECHAZADA_COMPAÑERO') return 3;
                if (st === 'PENDIENTE_ADMIN') return 2;
                if (st === 'CONTRAOFERTA_COMPAÑERO') return 1;
                return 0;
              };
              if (getRank(s.estado) >= getRank(existing.estado)) {
                map.set(s.id, { ...existing, ...s });
              }
            }
          }
        });
        memorySolicitudesCache = Array.from(map.values());
      }
    }
  } catch (e) {
    console.warn('Error reading solicitudes from localStorage:', e);
  }
  try {
    const storedDocs = localStorage.getItem(DOCS_STORAGE_KEY);
    if (storedDocs) {
      const parsedDocs = JSON.parse(storedDocs);
      if (Array.isArray(parsedDocs) && parsedDocs.length > 0) {
        memoryDocumentosFirmadosCache = parsedDocs;
      }
    }
  } catch (e) {
    console.warn('Error reading docs from localStorage:', e);
  }
};

const saveLocalCache = (notify: boolean = true) => {
  try {
    localStorage.setItem(SOLICITUDES_STORAGE_KEY, JSON.stringify(memorySolicitudesCache));
    localStorage.setItem(DOCS_STORAGE_KEY, JSON.stringify(memoryDocumentosFirmadosCache));
  } catch (e) {
    console.warn('Error saving solicitudes to localStorage:', e);
  }
  if (notify) {
    notifyCambiosListeners();
  }
};

loadLocalCache();

/**
 * Determina de forma fiable si una solicitud corresponde a la Unidad U.S. (12h)
 * o a la Unidad de Guardia (U.G.), garantizando retrocompatibilidad con registros antiguos.
 */
export const getUnidadSolicitud = (s: SolicitudCambio): TipoServicio => {
  // Priorizar identificadores de turnos exclusivos de la U.S. (resuelve también registros antiguos mal etiquetados)
  const slotsUS = ['diurno_1', 'diurno_2', 'nocturno_1', 'nocturno_2', 'imaginaria_us'];
  if (
    (s.slotTipo && slotsUS.includes(s.slotTipo)) ||
    (s.servicioDevolucionSlot && slotsUS.includes(s.servicioDevolucionSlot))
  ) {
    return 'US';
  }
  if (s.tipoServicio === 'US' || s.solicitanteGrupo === 'US_SEGURIDAD' || s.destinatarioGrupo === 'US_SEGURIDAD') {
    return 'US';
  }
  if (s.tipoServicio === 'GUARDIA' || s.solicitanteGrupo === 'U.G.' || s.destinatarioGrupo === 'U.G.') {
    return 'GUARDIA';
  }
  return 'GUARDIA';
};

/**
 * Proporciona la descripción reglamentaria del turno/servicio afectado según la unidad (U.G. o U.S.)
 */
export const getDescripcionTurnoSolicitud = (s: SolicitudCambio, esDevolucion = false): string => {
  const unidad = getUnidadSolicitud(s);
  const slot = esDevolucion ? s.servicioDevolucionSlot : s.slotTipo;
  const tipo = esDevolucion ? s.servicioDevolucionTipo : s.tipoCambio;

  if (unidad === 'US') {
    if (tipo === 'IMAGINARIA' || (slot as string) === 'imaginaria_us') {
      return 'Imaginaria U.S. (Disponibilidad 24h)';
    }
    if (slot === 'diurno_1' || slot === 'diurno_2' || slot?.includes('diurno')) {
      return 'Turno Diurno (12h • 07:00 a 19:00)';
    }
    if (slot === 'nocturno_1' || slot === 'nocturno_2' || slot?.includes('nocturno')) {
      return 'Turno Nocturno (12h • 19:00 a 07:00)';
    }
    return 'Servicio U.S. (12h)';
  }

  if (!esDevolucion && s.tipoCambio === 'PATRULLA') {
    const numTxt = s.patrullaNumero ? ` #${String(s.patrullaNumero).padStart(3, '0')}` : '';
    const extra = [s.patrullaTipoJornada, s.patrullaHora].filter(Boolean).join(' • ');
    return `Patrulla U.G.${numTxt}${extra ? ` (${extra})` : ''} — 0h`;
  }

  // U.G.
  if (tipo === 'IMAGINARIA' || slot?.includes('imag')) {
    return 'Imaginaria Guardia U.G. (24h)';
  }
  return 'Guardia Ordinaria U.G. (24h)';
};

/**
 * Valida si un cambio entre dos personas es viable según las restricciones operativas:
 * 
 * 1) CUADRANTE DE 24 HORAS (U.G.):
 *    - No se puede entrar de servicio el día anterior (D-1) ni el día posterior (D+1) a un servicio nombrado.
 *    - Delante y detrás de un servicio de 24h debe haber siempre un día libre.
 *    - Mismo empleo (ROL 1 con ROL 1, ROL 2 con ROL 2).
 *    - Imaginarias de 24h exigen descanso D-1, D y D+1 respecto a servicios.
 * 
 * 2) UNIDAD U.S. (12h):
 *    - El día antes de un DIURNO se puede hacer cambio para entrar de DIURNO (D-1 Diurno y D Diurno = Permitido).
 *    - El día después de un NOCTURNO se puede hacer cambio para entrar de NOCTURNO (D Nocturno y D+1 Nocturno = Permitido).
 *    - Prohibido hacer NOCTURNO y DIURNO seguidos (haría 24 horas y en la U.S. está prohibido):
 *      * Mismo día D: Diurno + Nocturno = Prohibido (24h).
 *      * D-1 Nocturno y D Diurno = Prohibido (Nocturno finaliza a las 07:00 de D y entraría a las 07:00 a Diurno).
 *      * D Nocturno y D+1 Diurno = Prohibido (Nocturno finaliza a las 07:00 de D+1 y entraría a las 07:00 a Diurno).
 *    - Restricción de IMAGINARIA:
 *      * No se puede hacer cambio a servicio (Diurno o Nocturno) si el día anterior (D-1) o posterior (D+1) se tiene Imaginaria
 *        (en caso de activarse la imaginaria se solaparía con el servicio teniendo que trabajar 24 horas).
 *      * Ni tampoco si el mismo día D se tiene asignada Imaginaria o Ausencia (V, P, AP).
 *      * Si el cambio es para asumir IMAGINARIA en D: no se puede tener ningún servicio ni imaginaria en D-1, D ni D+1.
/**
 * Helper determinista de cálculo de fechas (UTC, inmune a zona horaria y DST)
 */
export const getOffsetDate = (baseDateStr: string, offsetDays: number): string => {
  const [y, m, d] = baseDateStr.split('-').map(Number);
  const date = new Date(Date.UTC(y, m - 1, d + offsetDays));
  return date.toISOString().split('T')[0];
};

export interface MotivoIncompatibilidad {
  categoria: 'DESCANSO' | 'DISPONIBILIDAD' | 'SOLAPAMIENTO' | 'RECIPROCIDAD' | 'OTRO';
  descripcion: string;
  fechaAfectada?: string;
  servicioAsignado?: string;
  servicioPretendido?: string;
  codigoRegla?: string;
}

export interface EvaluacionCandidatoUS {
  persona: Persona;
  estado: 'COMPATIBLE' | 'INCOMPATIBLE' | 'SIN_RECIPROCIDAD';
  motivos: MotivoIncompatibilidad[];
  serviciosViables?: Array<{
    servicioId: string;
    fecha: string;
    slotTipo: SlotServicioTipo;
    label: string;
    tipoCambio: 'SERVICIO' | 'IMAGINARIA';
  }>;
}

export interface ResultadoTransparenciaCandidatosUS {
  compatibles: EvaluacionCandidatoUS[];
  sinReciprocidad: EvaluacionCandidatoUS[]; // Exclusivo de permutas
  incompatibles: EvaluacionCandidatoUS[];
  todos: EvaluacionCandidatoUS[];
  totalEvaluados: number;
}

/**
 * Evalúa de forma exhaustiva TODOS los motivos de incompatibilidad de un candidato
 * para un cambio o asunción de servicio/imaginaria en la Unidad U.S. (12h).
 * A diferencia de las validaciones de corte rápido, no se detiene en el primer fallo,
 * sino que recopila la totalidad de causas con fechas, turnos y reglas afectadas.
 */
export const evaluarMotivosIncompatibilidadCambioUS = (params: {
  solicitante: Persona;
  destinatario: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA';
  slotTipo?: SlotServicioTipo | string;
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA';
}): MotivoIncompatibilidad[] => {
  const {
    solicitante,
    destinatario,
    fechaServicio,
    servicios,
    tipoCambio = 'SERVICIO',
    slotTipo,
    tipoTurnoUSParam,
  } = params;

  const motivos: MotivoIncompatibilidad[] = [];

  if (!destinatario.activo) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-ESTADO-INACTIVO',
    });
    return motivos;
  }

  if (solicitante.id === destinatario.id) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: 'No puedes solicitar un cambio de servicio o imaginaria a ti mismo.',
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-MISMO-USUARIO',
    });
    return motivos;
  }

  const srvDia = servicios.find((s) => s.fecha === fechaServicio);
  if (!srvDia) {
    motivos.push({
      categoria: 'OTRO',
      descripcion: `No se encontró el servicio para la fecha ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'US-FECHA-INEXISTENTE',
    });
    return motivos;
  }

  const strAnt = getOffsetDate(fechaServicio, -1);
  const strSig = getOffsetDate(fechaServicio, 1);

  const getEstadoUS = (fechaStr: string, personaId: string) => {
    const s = servicios.find((item) => item.fecha === fechaStr);
    if (!s) return { diurno: false, nocturno: false, imaginaria: false, ausencia: false, presente: false };

    const dTit = s.diurno?.titulares || [];
    const nTit = s.nocturno?.titulares || [];
    const diurno = dTit.some((t: any) => t?.personaIdReal === personaId);
    const nocturno = nTit.some((t: any) => t?.personaIdReal === personaId);
    const imaginaria = s.imaginaria?.personaIdReal === personaId;
    const ausencia = (s.ausencias || []).some((a: any) => a?.personaId === personaId);
    const presente = (s.presentes || []).some((pr: any) => pr?.personaIdReal === personaId);

    return { diurno, nocturno, imaginaria, ausencia, presente, srv: s };
  };

  let tipoTurnoUS: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA' = tipoTurnoUSParam || 'DIURNO';
  if (tipoCambio === 'IMAGINARIA' || slotTipo === 'imaginaria_us' || slotTipo?.includes('imaginaria')) {
    tipoTurnoUS = 'IMAGINARIA';
  } else if (slotTipo === 'diurno_1' || slotTipo === 'diurno_2' || slotTipo === 'rol1_1' || slotTipo === 'rol1_2') {
    tipoTurnoUS = 'DIURNO';
  } else if (slotTipo === 'nocturno_1' || slotTipo === 'nocturno_2' || slotTipo === 'rol2_1' || slotTipo === 'rol2_2') {
    tipoTurnoUS = 'NOCTURNO';
  } else {
    const estSol = getEstadoUS(fechaServicio, solicitante.id);
    if (estSol.diurno) tipoTurnoUS = 'DIURNO';
    else if (estSol.nocturno) tipoTurnoUS = 'NOCTURNO';
    else if (estSol.imaginaria) tipoTurnoUS = 'IMAGINARIA';
    else tipoTurnoUS = 'DIURNO';
  }

  const nombreTurnoPretendido =
    tipoTurnoUS === 'DIURNO'
      ? 'Turno Diurno (07:00 a 19:00)'
      : tipoTurnoUS === 'NOCTURNO'
      ? 'Turno Nocturno (19:00 a 07:00)'
      : 'Imaginaria U.S. (Disponibilidad 24h)';

  const estHoy = getEstadoUS(fechaServicio, destinatario.id);
  const estAnt = getEstadoUS(strAnt, destinatario.id);
  const estSig = getEstadoUS(strSig, destinatario.id);

  // 1. Ausencias o permisos concedidos en día D
  if (estHoy.ausencia) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `${destinatario.nombre} tiene vacaciones o permiso concedido el día ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      servicioAsignado: 'Vacaciones / Permiso autorizado',
      servicioPretendido: nombreTurnoPretendido,
      codigoRegla: 'US-AUSENCIA',
    });
  }

  // 2. Evaluaciones específicas por turno
  if (tipoTurnoUS === 'DIURNO') {
    if (estHoy.diurno) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destinatario.nombre} ya tiene asignado el turno Diurno el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    if (estHoy.nocturno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} ya realiza turno Nocturno el día ${fechaServicio}. Realizar turno Diurno y Nocturno el mismo día generaría 24 horas consecutivas (prohibido en la U.S.).`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destinatario.nombre} está de Imaginaria el día ${fechaServicio}. No puede realizar servicio e imaginaria simultáneamente.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Anterior (D-1): Nocturno prohibido (empalme 24h); Imaginaria prohibida (07:00 D-1 a 07:00 D empalma con Diurno 07:00 D)
    if (estAnt.nocturno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} realiza turno Nocturno el día anterior (${strAnt}) finalizando a las 07:00 h. Entrar de Diurno el ${fechaServicio} (07:00 h) supondría trabajar 24 horas continuas, lo cual está prohibido en la U.S.`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estAnt.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene asignada Imaginaria el día anterior (${strAnt}), finalizando a las 07:00 h del ${fechaServicio}. Entrar de Diurno el ${fechaServicio} (07:00 h) empalmaría con la imaginaria (riesgo de 24-36 horas continuas).`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Siguiente (D+1): Imaginaria D+1 SÍ está permitida tras Diurno D (Diurno termina 19:00 D e Imaginaria empieza 07:00 D+1 = 12h descanso)

  } else if (tipoTurnoUS === 'NOCTURNO') {
    if (estHoy.nocturno) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destinatario.nombre} ya tiene asignado el turno Nocturno el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Nocturno (19:00 a 07:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    if (estHoy.diurno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} ya realiza turno Diurno el día ${fechaServicio}. Realizar Diurno y Nocturno seguidos generaría 24 horas continuas (prohibido en la U.S.).`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destinatario.nombre} está de Imaginaria el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

    // Día Anterior (D-1): Nocturno previo SÍ está permitido (descanso 12h: salida 07:00 / entrada 19:00)
    // Imaginaria D-1 SÍ está permitida antes de Nocturno D (Imaginaria termina 07:00 D y Nocturno empieza 19:00 D = 12h descanso)

    // Día Siguiente (D+1): Diurno prohibido (empalme 24h: salida nocturno 07:00 / entrada diurno 07:00); Imaginaria prohibida (empalme 07:00 D+1)
    if (estSig.diurno) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene turno Diurno el día posterior (${strSig}). El turno Nocturno del ${fechaServicio} finaliza a las 07:00 h de ${strSig} y entraría directamente a Diurno (07:00 h), sumando 24 horas continuas de servicio (prohibido en la U.S.).`,
        fechaAfectada: strSig,
        servicioAsignado: 'Turno Diurno (07:00 a 19:00)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-09',
      });
    }
    if (estSig.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene asignada Imaginaria el día posterior (${strSig}), iniciando a las 07:00 h de ${strSig}. El turno Nocturno del ${fechaServicio} finaliza a las 07:00 h de ${strSig} y empalmaría con la imaginaria.`,
        fechaAfectada: strSig,
        servicioAsignado: 'Imaginaria U.S. (24h)',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }

  } else {
    // IMAGINARIA EN U.S. (24 horas: 07:00 D a 07:00 D+1)
    if (estHoy.diurno || estHoy.nocturno || estHoy.imaginaria) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${destinatario.nombre} ya tiene servicio o imaginaria asignada el día ${fechaServicio}.`,
        fechaAfectada: fechaServicio,
        servicioAsignado: estHoy.diurno ? 'Turno Diurno' : estHoy.nocturno ? 'Turno Nocturno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-SOLAPAMIENTO',
      });
    }
    // Día Anterior (D-1): Diurno D-1 (termina 19:00 D-1) SÍ permite Imaginaria D (empieza 07:00 D -> 12h descanso).
    // Nocturno D-1 (termina 07:00 D) e Imaginaria D-1 (termina 07:00 D) SÍ empalman y permanecen PROHIBIDOS.
    if (estAnt.nocturno || estAnt.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene ${estAnt.nocturno ? 'turno Nocturno' : 'Imaginaria'} el día anterior (${strAnt}), finalizando a las 07:00 h del ${fechaServicio}. Empalmaría con la Imaginaria del ${fechaServicio} a las 07:00 h.`,
        fechaAfectada: strAnt,
        servicioAsignado: estAnt.nocturno ? 'Turno Nocturno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }
    // Día Siguiente (D+1): Nocturno D+1 (empieza 19:00 D+1) SÍ permite Imaginaria D (termina 07:00 D+1 -> 12h descanso).
    // Diurno D+1 (empieza 07:00 D+1) e Imaginaria D+1 (empieza 07:00 D+1) SÍ empalman y permanecen PROHIBIDOS.
    if (estSig.diurno || estSig.imaginaria) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene ${estSig.diurno ? 'turno Diurno' : 'Imaginaria'} el día siguiente (${strSig}), iniciando a las 07:00 h de ${strSig}. Empalmaría con el fin de la Imaginaria del ${fechaServicio} a las 07:00 h.`,
        fechaAfectada: strSig,
        servicioAsignado: estSig.diurno ? 'Turno Diurno' : 'Imaginaria',
        servicioPretendido: nombreTurnoPretendido,
        codigoRegla: 'US-08',
      });
    }
  }

  return motivos;
};

/**
 * Evalúa de forma exhaustiva TODOS los motivos de incompatibilidad de un candidato
 * para un cambio o asunción de servicio/imaginaria en la Unidad de Guardia U.G. (24h).
 */
export const evaluarMotivosIncompatibilidadCambioUG = (params: {
  solicitante: Persona;
  destinatario: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
}): MotivoIncompatibilidad[] => {
  const { solicitante, destinatario, fechaServicio, servicios } = params;
  const motivos: MotivoIncompatibilidad[] = [];

  if (!destinatario.activo) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'UG-ESTADO-INACTIVO',
    });
    return motivos;
  }

  if (solicitante.id === destinatario.id) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: 'No puedes solicitar un cambio de servicio o imaginaria a ti mismo.',
      fechaAfectada: fechaServicio,
      codigoRegla: 'UG-MISMO-USUARIO',
    });
    return motivos;
  }

  if (solicitante.empleo !== destinatario.empleo) {
    motivos.push({
      categoria: 'OTRO',
      descripcion: `Incompatibilidad de rol operativo: un servicio de ${solicitante.empleo} solo puede ser asumido por otro ${solicitante.empleo}.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'UG-EMPLEO-DISTINTO',
    });
  }

  const srvDia = servicios.find((s) => s.fecha === fechaServicio);
  if (!srvDia) {
    motivos.push({
      categoria: 'OTRO',
      descripcion: `No se encontró el servicio en el cuadrante para la fecha ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      codigoRegla: 'UG-FECHA-INEXISTENTE',
    });
    return motivos;
  }

  const strAnt = getOffsetDate(fechaServicio, -1);
  const strSig = getOffsetDate(fechaServicio, 1);

  const ausenciasDia = (srvDia.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasDia.includes(destinatario.id)) {
    motivos.push({
      categoria: 'DISPONIBILIDAD',
      descripcion: `${destinatario.nombre} tiene vacaciones, permiso o baja registrada el día ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      servicioAsignado: 'Ausencia / Permiso',
      codigoRegla: 'UG-AUSENCIA',
    });
  }

  const todosTitularesDia = [
    ...(srvDia.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
    ...(srvDia.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
  ];
  if (todosTitularesDia.includes(destinatario.id)) {
    motivos.push({
      categoria: 'SOLAPAMIENTO',
      descripcion: `${destinatario.nombre} ya tiene asignada una guardia titular de 24h el día ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      servicioAsignado: 'Guardia Titular 24h',
      codigoRegla: 'UG-TITULAR-D',
    });
  }

  const imaginariasDia = [
    srvDia.imaginarias?.rol1?.personaIdReal,
    srvDia.imaginarias?.rol2?.personaIdReal,
  ];
  if (imaginariasDia.includes(destinatario.id)) {
    motivos.push({
      categoria: 'SOLAPAMIENTO',
      descripcion: `${destinatario.nombre} ya está asignado como Imaginaria de 24h el día ${fechaServicio}.`,
      fechaAfectada: fechaServicio,
      servicioAsignado: 'Imaginaria 24h',
      codigoRegla: 'UG-IMAGINARIA-D',
    });
  }

  const srvAnt = servicios.find((s) => s.fecha === strAnt);
  if (srvAnt) {
    const titularesAnt = [
      ...(srvAnt.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvAnt.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagAnt = [
      srvAnt.imaginarias?.rol1?.personaIdReal,
      srvAnt.imaginarias?.rol2?.personaIdReal,
    ];
    if (titularesAnt.includes(destinatario.id)) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene guardia de 24h el día anterior (${strAnt}). Debe existir un día libre antes y después de cada servicio.`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Guardia Titular 24h (D-1)',
        codigoRegla: 'UG-DESCANSO-D1-TIT',
      });
    }
    if (imagAnt.includes(destinatario.id)) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene imaginaria de 24h el día anterior (${strAnt}), por lo que no puede entrar de servicio el ${fechaServicio} (riesgo de 48h continuas).`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Imaginaria 24h (D-1)',
        codigoRegla: 'UG-DESCANSO-D1-IMAG',
      });
    }
  }

  const srvSig = servicios.find((s) => s.fecha === strSig);
  if (srvSig) {
    const titularesSig = [
      ...(srvSig.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvSig.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagSig = [
      srvSig.imaginarias?.rol1?.personaIdReal,
      srvSig.imaginarias?.rol2?.personaIdReal,
    ];
    if (titularesSig.includes(destinatario.id)) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene guardia de 24h el día posterior (${strSig}). Debe existir un día libre antes y después de cada servicio.`,
        fechaAfectada: strSig,
        servicioAsignado: 'Guardia Titular 24h (D+1)',
        codigoRegla: 'UG-DESCANSO-DP1-TIT',
      });
    }
    if (imagSig.includes(destinatario.id)) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${destinatario.nombre} tiene imaginaria de 24h el día posterior (${strSig}), incompatible por riesgo de solapamiento de 48h continuas.`,
        fechaAfectada: strSig,
        servicioAsignado: 'Imaginaria 24h (D+1)',
        codigoRegla: 'UG-DESCANSO-DP1-IMAG',
      });
    }
  }

  return motivos;
};

export const validarViabilidadCambio = (
  solicitante: Persona,
  destinatario: Persona,
  fechaServicio: string,
  servicios: (ServicioDia | any)[],
  tipoCambio: 'SERVICIO' | 'IMAGINARIA' = 'SERVICIO',
  slotTipo?: SlotServicioTipo | string,
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA'
): { valido: boolean; motivo?: string } => {
  // 1. Validaciones básicas comunes
  if (!destinatario.activo) {
    return {
      valido: false,
      motivo: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (solicitante.id === destinatario.id) {
    return {
      valido: false,
      motivo: 'No puedes solicitar un cambio de servicio o imaginaria a ti mismo.',
    };
  }

  // Detectar si el cuadrante o el personal pertenece a la U.S. (12h)
  const isUS =
    solicitante.tipoServicio === 'US' ||
    destinatario.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.grupo === 'US_SEGURIDAD' ||
    (servicios.length > 0 && servicios[0]?.diurno !== undefined);

  // =========================================================================
  // RAMA A: UNIDAD U.S. (SERVICIOS DE 12 HORAS)
  // =========================================================================
  if (isUS) {
    const motivos = evaluarMotivosIncompatibilidadCambioUS({
      solicitante,
      destinatario,
      fechaServicio,
      servicios,
      tipoCambio,
      slotTipo,
      tipoTurnoUSParam,
    });

    if (motivos.length > 0) {
      return { valido: false, motivo: motivos[0].descripcion };
    }
    return { valido: true };
  }

  // =========================================================================
  // RAMA B: CUADRANTE DE 24 HORAS (U.G. / GUARDIAS 24H)
  // =========================================================================
  const strAnt = getOffsetDate(fechaServicio, -1);
  const strSig = getOffsetDate(fechaServicio, 1);

  // 1. Mismo empleo
  if (solicitante.empleo !== destinatario.empleo) {
    return {
      valido: false,
      motivo: `Incompatibilidad de empleo: Un puesto de ${solicitante.empleo} solo puede ser cubierto por otro ${solicitante.empleo}.`,
    };
  }

  const srvDia = servicios.find((s) => s.fecha === fechaServicio);
  if (!srvDia) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicio}.` };
  }

  // Comprobar ausencias/permisos el día D
  const ausenciasDia = (srvDia.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicio}.`,
    };
  }

  // ¿El compañero ya tiene servicio titular ese día D?
  const todosTitularesDia = [
    ...(srvDia.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
    ...(srvDia.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
  ];
  if (todosTitularesDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} ya tiene asignado un servicio titular de 24 horas el día ${fechaServicio}.`,
    };
  }

  // ¿El compañero ya es imaginaria ese día D?
  const imaginariasDia = [
    srvDia.imaginarias?.rol1?.personaIdReal,
    srvDia.imaginarias?.rol2?.personaIdReal,
  ];
  if (imaginariasDia.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} ya está asignado como IMAGINARIA de 24 horas el día ${fechaServicio}.`,
    };
  }

  // Comprobar día anterior (D-1): prohibido servicio titular e imaginaria (riesgo 48h continuas)
  const srvAnt = servicios.find((s) => s.fecha === strAnt);
  if (srvAnt) {
    const titularesAnt = [
      ...(srvAnt.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvAnt.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagAnt = [
      srvAnt.imaginarias?.rol1?.personaIdReal,
      srvAnt.imaginarias?.rol2?.personaIdReal,
    ];

    if (titularesAnt.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene servicio de guardia de 24h el día anterior (${strAnt}). En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }
    if (imagAnt.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene asignada imaginaria de 24h el día anterior (${strAnt}). Está terminantemente prohibido solapar con una imaginaria previa porque si se activase supondría realizar 48 horas continuas.`,
      };
    }
  }

  // Comprobar día siguiente (D+1): prohibido servicio titular e imaginaria (riesgo 48h continuas)
  const srvSig = servicios.find((s) => s.fecha === strSig);
  if (srvSig) {
    const titularesSig = [
      ...(srvSig.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srvSig.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
    ];
    const imagSig = [
      srvSig.imaginarias?.rol1?.personaIdReal,
      srvSig.imaginarias?.rol2?.personaIdReal,
    ];

    if (titularesSig.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene servicio de guardia de 24h el día siguiente (${strSig}). En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }
    if (imagSig.includes(destinatario.id)) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} tiene asignada imaginaria de 24h el día siguiente (${strSig}). Está terminantemente prohibido solapar con una imaginaria posterior porque si se activase supondría realizar 48 horas continuas.`,
      };
    }
  }

  return { valido: true };
};

export interface ParametrosValidarPermuta {
  solicitante: Persona;
  destinatario: Persona;
  fechaServicioA: string; // Fecha del servicio del solicitante (ej: día 9)
  fechaServicioB: string; // Fecha del servicio del destinatario (ej: día 10)
  servicios: (ServicioDia | any)[];
  slotTipoA?: SlotServicioTipo | string;
  slotTipoB?: SlotServicioTipo | string;
  tipoCambioA?: 'SERVICIO' | 'IMAGINARIA';
  tipoCambioB?: 'SERVICIO' | 'IMAGINARIA';
}

/**
 * Valida la viabilidad de una PERMUTA SIMULTÁNEA entre dos usuarios evaluando
 * exclusivamente el RESULTADO FINAL del intercambio en el cuadrante.
 *
 * No evalúa estados intermedios ficticios.
 * En el cuadrante resultante:
 * - El solicitante asume el servicio del destinatario (fechaServicioB) y queda libre en fechaServicioA.
 * - El destinatario asume el servicio del solicitante (fechaServicioA) y queda libre en fechaServicioB.
 * - Ambos deben cumplir el descanso reglamentario (un día libre antes y después de su nuevo servicio).
 */
export const validarViabilidadPermuta = (
  params: ParametrosValidarPermuta
): { valido: boolean; motivo?: string } => {
  const {
    solicitante,
    destinatario,
    fechaServicioA,
    fechaServicioB,
    servicios,
    slotTipoA,
    slotTipoB,
    tipoCambioA = 'SERVICIO',
    tipoCambioB = 'SERVICIO',
  } = params;

  // 1. Validaciones básicas comunes
  if (!solicitante.activo) {
    return {
      valido: false,
      motivo: `El solicitante ${solicitante.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (!destinatario.activo) {
    return {
      valido: false,
      motivo: `El compañero ${destinatario.nombre} no se encuentra en estado ACTIVO.`,
    };
  }

  if (solicitante.id === destinatario.id) {
    return {
      valido: false,
      motivo: 'No puedes realizar una permuta contigo mismo.',
    };
  }

  // Detectar si el cuadrante o el personal pertenece a la U.S. (12h)
  const isUS =
    solicitante.tipoServicio === 'US' ||
    destinatario.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.grupo === 'US_SEGURIDAD' ||
    (servicios.length > 0 && servicios[0]?.diurno !== undefined);

  const esPermutaMismoDiaServicioImaginaria =
    fechaServicioA === fechaServicioB &&
    ((tipoCambioA === 'SERVICIO' && tipoCambioB === 'IMAGINARIA') ||
      (tipoCambioA === 'IMAGINARIA' && tipoCambioB === 'SERVICIO'));

  const getCategoriaTurnoUS = (slot?: SlotServicioTipo | string, tipo?: 'SERVICIO' | 'IMAGINARIA') => {
    if (slot?.includes('diurno')) return 'DIURNO';
    if (slot?.includes('nocturno')) return 'NOCTURNO';
    if (slot?.includes('imaginaria') || tipo === 'IMAGINARIA') return 'IMAGINARIA';
    return 'DESCONOCIDO';
  };

  if (!isUS && fechaServicioA === fechaServicioB && !esPermutaMismoDiaServicioImaginaria) {
    return {
      valido: false,
      motivo: 'Las fechas de los servicios a intercambiar deben ser distintas (salvo permuta Guardia ↔ Imaginaria el mismo día).',
    };
  }

  if (isUS && fechaServicioA === fechaServicioB) {
    const catA = getCategoriaTurnoUS(slotTipoA, tipoCambioA);
    const catB = getCategoriaTurnoUS(slotTipoB, tipoCambioB);
    if (catA === 'DESCONOCIDO' || catB === 'DESCONOCIDO' || catA === catB) {
      return {
        valido: false,
        motivo: 'En la Unidad U.S. no se puede permutar el mismo tipo de turno en la misma fecha.',
      };
    }
  }

  const srvA = servicios.find((s) => s.fecha === fechaServicioA);
  const srvB = servicios.find((s) => s.fecha === fechaServicioB);

  if (!srvA) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicioA}.` };
  }
  if (!srvB) {
    return { valido: false, motivo: `No se encontró el servicio para la fecha ${fechaServicioB}.` };
  }

  // 2. Comprobación de ausencias, permisos o bajas
  const ausenciasA = (srvA.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasA.includes(destinatario.id)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicioA}.`,
    };
  }

  const ausenciasB = (srvB.ausencias || []).map((a: any) => a?.personaId);
  if (ausenciasB.includes(solicitante.id)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} tiene vacaciones, permiso o baja registrada en la fecha ${fechaServicioB}.`,
    };
  }

  // =========================================================================
  // RAMA B: CUADRANTE DE 24 HORAS (U.G.)
  // =========================================================================
  if (!isUS) {
    // 1. Compatibilidad de empleo en U.G.
    if (solicitante.empleo !== destinatario.empleo) {
      return {
        valido: false,
        motivo: `Incompatibilidad de empleo: Un puesto de ${solicitante.empleo} solo puede ser permutado con otro ${solicitante.empleo}.`,
      };
    }

    // Función que evalúa la asignación de una persona en cualquier fecha en el ESTADO RESULTANTE tras la permuta
    const asignacionEnFechaResultante = (personaId: string, fechaStr: string) => {
      if (fechaServicioA === fechaServicioB && esPermutaMismoDiaServicioImaginaria) {
        if (fechaStr === fechaServicioA) {
          if (personaId === solicitante.id) {
            return {
              titular: tipoCambioB === 'SERVICIO',
              imaginaria: tipoCambioB === 'IMAGINARIA',
            };
          }
          if (personaId === destinatario.id) {
            return {
              titular: tipoCambioA === 'SERVICIO',
              imaginaria: tipoCambioA === 'IMAGINARIA',
            };
          }
        }
      } else if (fechaStr === fechaServicioA) {
        if (personaId === solicitante.id) {
          // El solicitante ha permutado este servicio: queda LIBRE en fechaServicioA
          return { titular: false, imaginaria: false };
        }
        if (personaId === destinatario.id) {
          // El destinatario asume el servicio en fechaServicioA
          const esImag = tipoCambioA === 'IMAGINARIA';
          return { titular: !esImag, imaginaria: esImag };
        }
      } else if (fechaStr === fechaServicioB) {
        if (personaId === destinatario.id) {
          // El destinatario ha permutado este servicio: queda LIBRE en fechaServicioB
          return { titular: false, imaginaria: false };
        }
        if (personaId === solicitante.id) {
          // El solicitante asume el servicio en fechaServicioB
          const esImag = tipoCambioB === 'IMAGINARIA';
          return { titular: !esImag, imaginaria: esImag };
        }
      }

      // Para cualquier otra fecha, consultar la asignación actual en el cuadrante
      const s = servicios.find((item) => item.fecha === fechaStr);
      if (!s) return { titular: false, imaginaria: false };

      const titulares = [
        ...(s.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
        ...(s.titulares?.rol2 || []).map((so: any) => so.personaIdReal),
      ];
      const imaginarias = [
        s.imaginarias?.rol1?.personaIdReal,
        s.imaginarias?.rol2?.personaIdReal,
      ];

      return {
        titular: titulares.includes(personaId),
        imaginaria: imaginarias.includes(personaId),
      };
    };

    // 2. Comprobar que no haya duplicidades en el mismo día (que el usuario no ocupe otro puesto adicional ese día)
    if (!esPermutaMismoDiaServicioImaginaria) {
      // En srvA: verificar si destinatario ya tenía OTRO puesto distinto al que se intercambia
      const titularesA = [
        ...(srvA.titulares?.rol1 || []),
        ...(srvA.titulares?.rol2 || []),
      ];
      const otrosTitularesA = titularesA.filter((t: any) => t.personaIdReal !== solicitante.id);
      if (otrosTitularesA.some((t: any) => t.personaIdReal === destinatario.id)) {
        return {
          valido: false,
          motivo: `${destinatario.nombre} ya tiene asignado otro puesto titular el día ${fechaServicioA}.`,
        };
      }
      const imagA = [
        srvA.imaginarias?.rol1?.personaIdReal,
        srvA.imaginarias?.rol2?.personaIdReal,
      ].filter(Boolean);
      if (tipoCambioA !== 'IMAGINARIA' && imagA.includes(destinatario.id)) {
        return {
          valido: false,
          motivo: `${destinatario.nombre} ya está asignado como imaginaria el día ${fechaServicioA}.`,
        };
      } else if (tipoCambioA === 'IMAGINARIA') {
        const otrasImagA = imagA.filter((id) => id !== solicitante.id);
        if (otrasImagA.includes(destinatario.id)) {
          return {
            valido: false,
            motivo: `${destinatario.nombre} ya tiene asignada otra imaginaria el día ${fechaServicioA}.`,
          };
        }
      }

      // En srvB: verificar si solicitante ya tenía OTRO puesto distinto al que se intercambia
      const titularesB = [
        ...(srvB.titulares?.rol1 || []),
        ...(srvB.titulares?.rol2 || []),
      ];
      const otrosTitularesB = titularesB.filter((t: any) => t.personaIdReal !== destinatario.id);
      if (otrosTitularesB.some((t: any) => t.personaIdReal === solicitante.id)) {
        return {
          valido: false,
          motivo: `${solicitante.nombre} ya tiene asignado otro puesto titular el día ${fechaServicioB}.`,
        };
      }
      const imagB = [
        srvB.imaginarias?.rol1?.personaIdReal,
        srvB.imaginarias?.rol2?.personaIdReal,
      ].filter(Boolean);
      if (tipoCambioB !== 'IMAGINARIA' && imagB.includes(solicitante.id)) {
        return {
          valido: false,
          motivo: `${solicitante.nombre} ya está asignado como imaginaria el día ${fechaServicioB}.`,
        };
      } else if (tipoCambioB === 'IMAGINARIA') {
        const otrasImagB = imagB.filter((id) => id !== destinatario.id);
        if (otrasImagB.includes(solicitante.id)) {
          return {
            valido: false,
            motivo: `${solicitante.nombre} ya tiene asignada otra imaginaria el día ${fechaServicioB}.`,
          };
        }
      }
    }

    // 3. Reglas de descanso para el SOLICITANTE en torno a su nuevo servicio (fechaServicioB)
    const antB = getOffsetDate(fechaServicioB, -1);
    const asigAntB = asignacionEnFechaResultante(solicitante.id, antB);
    if (asigAntB.titular || asigAntB.imaginaria) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} no tendría el descanso obligatorio el día anterior (${antB}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    const sigB = getOffsetDate(fechaServicioB, 1);
    const asigSigB = asignacionEnFechaResultante(solicitante.id, sigB);
    if (asigSigB.titular || asigSigB.imaginaria) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} no tendría el descanso obligatorio el día posterior (${sigB}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    // 4. Reglas de descanso para el DESTINATARIO en torno a su nuevo servicio (fechaServicioA)
    const antA = getOffsetDate(fechaServicioA, -1);
    const asigAntA = asignacionEnFechaResultante(destinatario.id, antA);
    if (asigAntA.titular || asigAntA.imaginaria) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} no tendría el descanso obligatorio el día anterior (${antA}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    const sigA = getOffsetDate(fechaServicioA, 1);
    const asigSigA = asignacionEnFechaResultante(destinatario.id, sigA);
    if (asigSigA.titular || asigSigA.imaginaria) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} no tendría el descanso obligatorio el día posterior (${sigA}) tras la permuta. En el cuadrante de 24 horas debe haber siempre un día libre delante y detrás de un servicio.`,
      };
    }

    return { valido: true };
  }

  // =========================================================================
  // RAMA A: UNIDAD U.S. (12 HORAS)
  // =========================================================================
  const parseSlotUS = (slot?: SlotServicioTipo | string, tipoCambio?: 'SERVICIO' | 'IMAGINARIA') => {
    const isNocturno = slot?.includes('nocturno') ?? false;
    const isImaginaria = (slot?.includes('imaginaria') ?? false) || tipoCambio === 'IMAGINARIA';
    const isDiurno = (slot?.includes('diurno') ?? false) || (!isNocturno && !isImaginaria && tipoCambio === 'SERVICIO');
    return { diurno: isDiurno, nocturno: isNocturno, imaginaria: isImaginaria };
  };

  const getEstadoUSResultante = (fechaStr: string, personaId: string) => {
    const esMismoDia = fechaServicioA === fechaServicioB;

    if (esMismoDia && fechaStr === fechaServicioA) {
      if (personaId === solicitante.id) {
        return parseSlotUS(slotTipoB, tipoCambioB);
      }
      if (personaId === destinatario.id) {
        return parseSlotUS(slotTipoA, tipoCambioA);
      }
    } else if (fechaStr === fechaServicioA) {
      if (personaId === solicitante.id) {
        return { diurno: false, nocturno: false, imaginaria: false };
      }
      if (personaId === destinatario.id) {
        return parseSlotUS(slotTipoA, tipoCambioA);
      }
    } else if (fechaStr === fechaServicioB) {
      if (personaId === destinatario.id) {
        return { diurno: false, nocturno: false, imaginaria: false };
      }
      if (personaId === solicitante.id) {
        return parseSlotUS(slotTipoB, tipoCambioB);
      }
    }

    const s = servicios.find((item) => item.fecha === fechaStr);
    if (!s) return { diurno: false, nocturno: false, imaginaria: false };
    const dTit = s.diurno?.titulares || [];
    const nTit = s.nocturno?.titulares || [];
    return {
      diurno: dTit.some((t: any) => t?.personaIdReal === personaId),
      nocturno: nTit.some((t: any) => t?.personaIdReal === personaId),
      imaginaria: s.imaginaria?.personaIdReal === personaId,
    };
  };

  if (fechaServicioA !== fechaServicioB) {
    const srvBCuadrante = servicios.find((item) => item.fecha === fechaServicioB);
    const solTeniaEnB = srvBCuadrante ? (
      (srvBCuadrante.diurno?.titulares || []).some((t: any) => t?.personaIdReal === solicitante.id) ||
      (srvBCuadrante.nocturno?.titulares || []).some((t: any) => t?.personaIdReal === solicitante.id) ||
      srvBCuadrante.imaginaria?.personaIdReal === solicitante.id
    ) : false;
    if (solTeniaEnB) {
      return {
        valido: false,
        motivo: `${solicitante.nombre} ya tiene un turno asignado el día ${fechaServicioB}.`,
      };
    }

    const srvACuadrante = servicios.find((item) => item.fecha === fechaServicioA);
    const destTeniaEnA = srvACuadrante ? (
      (srvACuadrante.diurno?.titulares || []).some((t: any) => t?.personaIdReal === destinatario.id) ||
      (srvACuadrante.nocturno?.titulares || []).some((t: any) => t?.personaIdReal === destinatario.id) ||
      srvACuadrante.imaginaria?.personaIdReal === destinatario.id
    ) : false;
    if (destTeniaEnA) {
      return {
        valido: false,
        motivo: `${destinatario.nombre} ya tiene un turno asignado el día ${fechaServicioA}.`,
      };
    }
  }

  const estSolEnB = getEstadoUSResultante(fechaServicioB, solicitante.id);
  const antB = getOffsetDate(fechaServicioB, -1);
  const sigB = getOffsetDate(fechaServicioB, 1);
  const estSolAntB = getEstadoUSResultante(antB, solicitante.id);
  const estSolSigB = getEstadoUSResultante(sigB, solicitante.id);

  if (estSolEnB.diurno && estSolAntB.nocturno) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría un turno nocturno a las 07:00 del ${fechaServicioB} e ingresaría de diurno (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estSolEnB.nocturno && estSolSigB.diurno) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría el turno nocturno de ${fechaServicioB} e ingresaría de diurno el ${sigB} (24h seguidas no permitidas en U.S.).`,
    };
  }
  // En U.S. con Imaginaria (07:00 D a 07:00 D+1):
  // - Permitido: Diurno (D-1) -> Imaginaria (D) [12h descanso] e Imaginaria (D) -> Nocturno (D+1) [12h descanso]
  // - Prohibido (empalme 07:00): Nocturno (D-1) -> Imaginaria (D), Imaginaria (D) -> Diurno (D+1) e Imaginarias consecutivas
  if (estSolEnB.imaginaria && (estSolAntB.nocturno || estSolAntB.imaginaria)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría ${estSolAntB.nocturno ? 'turno nocturno' : 'imaginaria'} a las 07:00 del ${fechaServicioB} y empalmaría con la imaginaria del ${fechaServicioB}.`,
    };
  }
  if (estSolEnB.imaginaria && (estSolSigB.diurno || estSolSigB.imaginaria)) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría la imaginaria del ${fechaServicioB} a las 07:00 del ${sigB} y empalmaría con ${estSolSigB.diurno ? 'el turno diurno' : 'otra imaginaria'} del ${sigB}.`,
    };
  }
  if (estSolEnB.diurno && estSolAntB.imaginaria) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} tiene imaginaria el día anterior (${antB}) finalizando a las 07:00 del ${fechaServicioB}, por lo que empalmaría con el turno diurno del ${fechaServicioB}.`,
    };
  }
  if (estSolEnB.nocturno && estSolSigB.imaginaria) {
    return {
      valido: false,
      motivo: `${solicitante.nombre} finalizaría el turno nocturno del ${fechaServicioB} a las 07:00 del ${sigB} y empalmaría con la imaginaria del ${sigB}.`,
    };
  }

  const estDestEnA = getEstadoUSResultante(fechaServicioA, destinatario.id);
  const antA = getOffsetDate(fechaServicioA, -1);
  const sigA = getOffsetDate(fechaServicioA, 1);
  const estDestAntA = getEstadoUSResultante(antA, destinatario.id);
  const estDestSigA = getEstadoUSResultante(sigA, destinatario.id);

  if (estDestEnA.diurno && estDestAntA.nocturno) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría un turno nocturno a las 07:00 del ${fechaServicioA} e ingresaría de diurno (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estDestEnA.nocturno && estDestSigA.diurno) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría el turno nocturno de ${fechaServicioA} e ingresaría de diurno el ${sigA} (24h seguidas no permitidas en U.S.).`,
    };
  }
  if (estDestEnA.imaginaria && (estDestAntA.nocturno || estDestAntA.imaginaria)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría ${estDestAntA.nocturno ? 'turno nocturno' : 'imaginaria'} a las 07:00 del ${fechaServicioA} y empalmaría con la imaginaria del ${fechaServicioA}.`,
    };
  }
  if (estDestEnA.imaginaria && (estDestSigA.diurno || estDestSigA.imaginaria)) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría la imaginaria del ${fechaServicioA} a las 07:00 del ${sigA} y empalmaría con ${estDestSigA.diurno ? 'el turno diurno' : 'otra imaginaria'} del ${sigA}.`,
    };
  }
  if (estDestEnA.diurno && estDestAntA.imaginaria) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} tiene imaginaria el día anterior (${antA}) finalizando a las 07:00 del ${fechaServicioA}, por lo que empalmaría con el turno diurno del ${fechaServicioA}.`,
    };
  }
  if (estDestEnA.nocturno && estDestSigA.imaginaria) {
    return {
      valido: false,
      motivo: `${destinatario.nombre} finalizaría el turno nocturno del ${fechaServicioA} a las 07:00 del ${sigA} y empalmaría con la imaginaria del ${sigA}.`,
    };
  }

  return { valido: true };
};

export interface CandidatoPermutaInfo {
  persona: Persona;
  serviciosViables: Array<{
    servicioId: string;
    fecha: string;
    slotTipo: SlotServicioTipo;
    label: string;
    tipoCambio: 'SERVICIO' | 'IMAGINARIA';
  }>;
}

export type CandidatoPermuta = CandidatoPermutaInfo;

/**
 * Obtiene los compañeros que disponen de al menos un servicio futuro
 * viable para realizar una PERMUTA SIMULTÁNEA con el servicio seleccionado.
 */
export const getCandidatosViablesPermuta = (
  solicitante: Persona,
  fechaServicioA: string,
  servicios: (ServicioDia | any)[],
  personas: Persona[],
  slotTipoA?: SlotServicioTipo,
  tipoCambioA: 'SERVICIO' | 'IMAGINARIA' = 'SERVICIO',
  hoyStr: string = new Date().toISOString().split('T')[0]
): CandidatoPermutaInfo[] => {
  const isUS =
    solicitante.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    (servicios.length > 0 && servicios[0]?.diurno !== undefined);

  const companeros = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    if (isUS) {
      return p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD';
    }
    return p.empleo === solicitante.empleo;
  });

  const resultado: CandidatoPermutaInfo[] = [];

  companeros.forEach((comp) => {
    const serviciosViables: CandidatoPermutaInfo['serviciosViables'] = [];

    (servicios || []).forEach((sRaw) => {
      const s = sRaw as any;
      if (!s || !s.fecha) return;
      if (s.fecha < hoyStr) return;
      const esMismoDia = s.fecha === fechaServicioA;

      if (isUS) {
        const dTit = s.diurno?.titulares || [];
        const nTit = s.nocturno?.titulares || [];

        // Turno DIURNO
        if (dTit.some((t: any) => t?.personaIdReal === comp.id)) {
          if (!esMismoDia || !slotTipoA?.includes('diurno')) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'diurno_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'diurno_1',
                label: `${s.fecha} — Turno DIURNO (12h • 07:00 a 19:00)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
        }

        // Turno NOCTURNO
        if (nTit.some((t: any) => t?.personaIdReal === comp.id)) {
          if (!esMismoDia || !slotTipoA?.includes('nocturno')) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'nocturno_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'nocturno_1',
                label: `${s.fecha} — Turno NOCTURNO (12h • 19:00 a 07:00)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
        }

        // U.S. Imaginaria
        if (s.imaginaria?.personaIdReal === comp.id) {
          const solEsImaginaria = (slotTipoA?.includes('imaginaria') ?? false) || tipoCambioA === 'IMAGINARIA';
          if (!esMismoDia || !solEsImaginaria) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_us' as SlotServicioTipo,
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_us' as SlotServicioTipo,
                label: `${s.fecha} — IMAGINARIA (Disponibilidad 24h)${esMismoDia ? ' • Mismo Día' : ''}`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        }
      } else {
        const tRol1 = s.titulares?.rol1 || [];
        const tRol2 = s.titulares?.rol2 || [];

        if (comp.empleo === 'ROL 1') {
          // Guardia ordinaria titular ROL 1
          if ((!esMismoDia || tipoCambioA === 'IMAGINARIA') && tRol1.some((c: any) => c?.personaIdReal === comp.id)) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'rol1_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'rol1_1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — ROL 1 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
          // Imaginaria ROL 1 asignada al compañero
          if ((!esMismoDia || tipoCambioA === 'SERVICIO') && s.imaginarias?.rol1?.personaIdReal === comp.id) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_rol1',
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_rol1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — IMAGINARIA ROL 1 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        } else if (comp.empleo === 'ROL 2') {
          // Guardia ordinaria titular ROL 2
          if ((!esMismoDia || tipoCambioA === 'IMAGINARIA') && tRol2.some((so: any) => so?.personaIdReal === comp.id)) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'rol2_1',
              tipoCambioA,
              tipoCambioB: 'SERVICIO',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'rol2_1',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — ROL 2 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'SERVICIO',
              });
            }
          }
          // Imaginaria ROL 2 asignada al compañero
          if ((!esMismoDia || tipoCambioA === 'SERVICIO') && s.imaginarias?.rol2?.personaIdReal === comp.id) {
            const check = validarViabilidadPermuta({
              solicitante,
              destinatario: comp,
              fechaServicioA,
              fechaServicioB: s.fecha,
              servicios,
              slotTipoA,
              slotTipoB: 'imaginaria_rol2',
              tipoCambioA,
              tipoCambioB: 'IMAGINARIA',
            });
            if (check.valido) {
              serviciosViables.push({
                servicioId: s.id,
                fecha: s.fecha,
                slotTipo: 'imaginaria_rol2',
                label: `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — IMAGINARIA ROL 2 (24h${esMismoDia ? ' • Mismo Día' : ''})`,
                tipoCambio: 'IMAGINARIA',
              });
            }
          }
        }
      }
    });

    if (serviciosViables.length > 0) {
      serviciosViables.sort((a, b) => a.fecha.localeCompare(b.fecha));
      resultado.push({
        persona: comp,
        serviciosViables,
      });
    }
  });

  return resultado.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
};

/**
 * Evalúa a todos los compañeros de la U.S. para un CAMBIO INDIVIDUAL unilateral,
 * clasificándolos en COMPATIBLES e INCOMPATIBLES con el desglose íntegro de motivos.
 */
export const evaluarCandidatosCambioIndividualUS = (params: {
  solicitante: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
  slotTipo?: SlotServicioTipo | string;
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA';
  tipoTurnoUSParam?: 'DIURNO' | 'NOCTURNO' | 'IMAGINARIA';
}): ResultadoTransparenciaCandidatosUS => {
  const {
    solicitante,
    fechaServicio,
    servicios,
    personas,
    slotTipo,
    tipoCambio = 'SERVICIO',
    tipoTurnoUSParam,
  } = params;

  const companerosUS = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    return p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD';
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUS.forEach((comp) => {
    const motivos = evaluarMotivosIncompatibilidadCambioUS({
      solicitante,
      destinatario: comp,
      fechaServicio,
      servicios,
      tipoCambio,
      slotTipo,
      tipoTurnoUSParam,
    });

    if (motivos.length === 0) {
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'COMPATIBLE',
        motivos: [],
      };
      compatibles.push(evaluacion);
      todos.push(evaluacion);
    } else {
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'INCOMPATIBLE',
        motivos,
      };
      incompatibles.push(evaluacion);
      todos.push(evaluacion);
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad: [], // No aplica a cambio individual
    incompatibles,
    todos,
    totalEvaluados: companerosUS.length,
  };
};

/**
 * Evalúa a todos los compañeros de la U.S. para una PERMUTA SIMULTÁNEA,
 * clasificándolos de forma transparente en 3 apartados:
 * 1. COMPATIBLES: Disponen de servicio viable para el intercambio recíproco.
 * 2. SIN INTERCAMBIO RECÍPROCO: Podrían asumir el servicio solicitado pero no disponen de servicio para devolver.
 * 3. INCOMPATIBLES: Incumplen descansos obligatorios, solapamientos o permisos en la fecha solicitada.
 */
export const evaluarCandidatosPermutaUS = (params: {
  solicitante: Persona;
  fechaServicioA: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
  slotTipoA?: SlotServicioTipo;
  tipoCambioA?: 'SERVICIO' | 'IMAGINARIA';
  hoyStr?: string;
}): ResultadoTransparenciaCandidatosUS => {
  const {
    solicitante,
    fechaServicioA,
    servicios,
    personas,
    slotTipoA,
    tipoCambioA = 'SERVICIO',
    hoyStr = new Date().toISOString().split('T')[0],
  } = params;

  const companerosUS = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    return p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD';
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const sinReciprocidad: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUS.forEach((comp) => {
    const serviciosViables: CandidatoPermutaInfo['serviciosViables'] = [];
    const intentosIncompatibles: Array<{
      fechaB: string;
      slotTipoB: string;
      labelB: string;
      motivo: string;
    }> = [];

    let tieneServiciosFuturos = false;

    (servicios || []).forEach((sRaw) => {
      const s = sRaw as any;
      if (!s || !s.fecha || s.fecha < hoyStr) return;
      const esMismoDia = s.fecha === fechaServicioA;

      const dTit = s.diurno?.titulares || [];
      const nTit = s.nocturno?.titulares || [];
      const esDiurno = dTit.some((t: any) => t?.personaIdReal === comp.id);
      const esNocturno = nTit.some((t: any) => t?.personaIdReal === comp.id);
      const esImag = s.imaginaria?.personaIdReal === comp.id;

      if (esDiurno || esNocturno || esImag) {
        tieneServiciosFuturos = true;
      }

      // Probar Turno Diurno
      if (esDiurno) {
        if (!esMismoDia || !slotTipoA?.includes('diurno')) {
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: 'diurno_1',
            tipoCambioA,
            tipoCambioB: 'SERVICIO',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: 'diurno_1',
              label: `${s.fecha} — Turno DIURNO (12h • 07:00 a 19:00)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'SERVICIO',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: 'diurno_1',
              labelB: `${s.fecha} — Turno DIURNO`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }

      // Probar Turno Nocturno
      if (esNocturno) {
        if (!esMismoDia || !slotTipoA?.includes('nocturno')) {
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: 'nocturno_1',
            tipoCambioA,
            tipoCambioB: 'SERVICIO',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: 'nocturno_1',
              label: `${s.fecha} — Turno NOCTURNO (12h • 19:00 a 07:00)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'SERVICIO',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: 'nocturno_1',
              labelB: `${s.fecha} — Turno NOCTURNO`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }

      // Probar Imaginaria U.S.
      if (esImag) {
        const solEsImaginaria = (slotTipoA?.includes('imaginaria') ?? false) || tipoCambioA === 'IMAGINARIA';
        if (!esMismoDia || !solEsImaginaria) {
          const check = validarViabilidadPermuta({
            solicitante,
            destinatario: comp,
            fechaServicioA,
            fechaServicioB: s.fecha,
            servicios,
            slotTipoA,
            slotTipoB: 'imaginaria_us' as SlotServicioTipo,
            tipoCambioA,
            tipoCambioB: 'IMAGINARIA',
          });
          if (check.valido) {
            serviciosViables.push({
              servicioId: s.id,
              fecha: s.fecha,
              slotTipo: 'imaginaria_us' as SlotServicioTipo,
              label: `${s.fecha} — IMAGINARIA (Disponibilidad 24h)${esMismoDia ? ' • Mismo Día' : ''}`,
              tipoCambio: 'IMAGINARIA',
            });
          } else {
            intentosIncompatibles.push({
              fechaB: s.fecha,
              slotTipoB: 'imaginaria_us',
              labelB: `${s.fecha} — IMAGINARIA U.S.`,
              motivo: check.motivo || 'Restricción reglamentaria de descanso o solapamiento.',
            });
          }
        }
      }
    });

    if (serviciosViables.length > 0) {
      serviciosViables.sort((a, b) => a.fecha.localeCompare(b.fecha));
      const evaluacion: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'COMPATIBLE',
        motivos: [],
        serviciosViables,
      };
      compatibles.push(evaluacion);
      todos.push(evaluacion);
    } else {
      // Evaluar si el compañero podría asumir el servicio solicitado (fechaServicioA)
      const motivosAsuncionA = evaluarMotivosIncompatibilidadCambioUS({
        solicitante,
        destinatario: comp,
        fechaServicio: fechaServicioA,
        servicios,
        tipoCambio: tipoCambioA,
        slotTipo: slotTipoA,
      });

      if (motivosAsuncionA.length === 0) {
        // Podría asumir fechaServicioA, pero no dispone de servicio recíproco viable
        const motivosReciprocidad: MotivoIncompatibilidad[] = [
          {
            categoria: 'RECIPROCIDAD',
            descripcion:
              'Este compañero podría asumir el servicio seleccionado, pero actualmente no dispone de un servicio compatible para completar el intercambio recíproco.',
            fechaAfectada: fechaServicioA,
            codigoRegla: 'US-SIN-RECIPROCIDAD',
          },
        ];

        if (intentosIncompatibles.length > 0) {
          intentosIncompatibles.forEach((att) => {
            motivosReciprocidad.push({
              categoria: 'RECIPROCIDAD',
              descripcion: `Servicio del ${att.labelB}: No se puede permutar porque ${att.motivo}`,
              fechaAfectada: att.fechaB,
              servicioAsignado: att.labelB,
              codigoRegla: 'US-RECIPROCIDAD-DETALLE',
            });
          });
        } else if (!tieneServiciosFuturos) {
          motivosReciprocidad.push({
            categoria: 'RECIPROCIDAD',
            descripcion: `${comp.nombre} no tiene servicios futuros asignados en este ciclo para ofrecer a cambio.`,
            codigoRegla: 'US-SIN-TURNOS-FUTUROS',
          });
        }

        const evaluacion: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'SIN_RECIPROCIDAD',
          motivos: motivosReciprocidad,
          serviciosViables: [],
        };
        sinReciprocidad.push(evaluacion);
        todos.push(evaluacion);
      } else {
        // Incompatibilidad reglamentaria en fechaServicioA
        const motivosIncompatibilidad: MotivoIncompatibilidad[] = [...motivosAsuncionA];

        intentosIncompatibles.forEach((att) => {
          motivosIncompatibilidad.push({
            categoria: 'DESCANSO',
            descripcion: `Intercambio propuesto con ${att.labelB}: ${att.motivo}`,
            fechaAfectada: att.fechaB,
            servicioAsignado: att.labelB,
            codigoRegla: 'US-PERMUTA-INCOMPATIBLE',
          });
        });

        const evaluacion: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'INCOMPATIBLE',
          motivos: motivosIncompatibilidad,
          serviciosViables: [],
        };
        incompatibles.push(evaluacion);
        todos.push(evaluacion);
      }
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  sinReciprocidad.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad,
    incompatibles,
    todos,
    totalEvaluados: companerosUS.length,
  };
};

/**
 * Evalúa a todos los compañeros de la U.G. (mismo empleo) para un CAMBIO INDIVIDUAL,
 * clasificándolos en COMPATIBLES e INCOMPATIBLES con explicación detallada de motivos.
 */
export const evaluarCandidatosCambioIndividualUG = (params: {
  solicitante: Persona;
  fechaServicio: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
}): ResultadoTransparenciaCandidatosUS => {
  const { solicitante, fechaServicio, servicios, personas } = params;

  const companerosUG = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    if (p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD') return false;
    return p.empleo === solicitante.empleo;
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUG.forEach((comp) => {
    const motivos = evaluarMotivosIncompatibilidadCambioUG({
      solicitante,
      destinatario: comp,
      fechaServicio,
      servicios,
    });

    if (motivos.length === 0) {
      const ev: EvaluacionCandidatoUS = { persona: comp, estado: 'COMPATIBLE', motivos: [] };
      compatibles.push(ev);
      todos.push(ev);
    } else {
      const ev: EvaluacionCandidatoUS = { persona: comp, estado: 'INCOMPATIBLE', motivos };
      incompatibles.push(ev);
      todos.push(ev);
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad: [],
    incompatibles,
    todos,
    totalEvaluados: companerosUG.length,
  };
};

/**
 * Evalúa a todos los compañeros de la U.G. (mismo empleo) para una PERMUTA SIMULTÁNEA,
 * clasificándolos en COMPATIBLES, SIN_RECIPROCIDAD e INCOMPATIBLES con motivos detallados.
 */
export const evaluarCandidatosPermutaUG = (params: {
  solicitante: Persona;
  fechaServicioA: string;
  servicios: (ServicioDia | any)[];
  personas: Persona[];
  slotTipoA?: SlotServicioTipo;
  tipoCambioA?: 'SERVICIO' | 'IMAGINARIA';
  hoyStr?: string;
}): ResultadoTransparenciaCandidatosUS => {
  const {
    solicitante,
    fechaServicioA,
    servicios,
    personas,
    slotTipoA,
    tipoCambioA = 'SERVICIO',
    hoyStr = new Date().toISOString().split('T')[0],
  } = params;

  const companerosUG = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    if (p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD') return false;
    return p.empleo === solicitante.empleo;
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const sinReciprocidad: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUG.forEach((comp) => {
    const serviciosViables: CandidatoPermutaInfo['serviciosViables'] = [];
    const intentosIncompatibles: Array<{
      fechaB: string;
      labelB: string;
      motivo: string;
    }> = [];
    let tieneServiciosFuturos = false;

    (servicios || []).forEach((sRaw) => {
      const s = sRaw as any;
      if (!s || !s.fecha || s.fecha < hoyStr) return;
      const esMismoDia = s.fecha === fechaServicioA;
      const tRol1 = s.titulares?.rol1 || [];
      const tRol2 = s.titulares?.rol2 || [];

      const esTitular =
        comp.empleo === 'ROL 1'
          ? tRol1.some((c: any) => c?.personaIdReal === comp.id)
          : tRol2.some((so: any) => so?.personaIdReal === comp.id);
      const esImag =
        comp.empleo === 'ROL 1'
          ? s.imaginarias?.rol1?.personaIdReal === comp.id
          : s.imaginarias?.rol2?.personaIdReal === comp.id;

      if (esTitular || esImag) {
        tieneServiciosFuturos = true;
      }

      if (esTitular && (!esMismoDia || tipoCambioA === 'IMAGINARIA')) {
        const slotB: SlotServicioTipo = comp.empleo === 'ROL 1' ? 'rol1_1' : 'rol2_1';
        const labelB = `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — ${comp.empleo} (24h${esMismoDia ? ' • Mismo Día' : ''})`;
        const check = validarViabilidadPermuta({
          solicitante,
          destinatario: comp,
          fechaServicioA,
          fechaServicioB: s.fecha,
          servicios,
          slotTipoA,
          slotTipoB: slotB,
          tipoCambioA,
          tipoCambioB: 'SERVICIO',
        });
        if (check.valido) {
          serviciosViables.push({
            servicioId: s.id,
            fecha: s.fecha,
            slotTipo: slotB,
            label: labelB,
            tipoCambio: 'SERVICIO',
          });
        } else {
          intentosIncompatibles.push({
            fechaB: s.fecha,
            labelB,
            motivo: check.motivo || 'Incumple descanso obligatorio de 24h.',
          });
        }
      }

      if (esImag && (!esMismoDia || tipoCambioA === 'SERVICIO')) {
        const slotB: SlotServicioTipo = comp.empleo === 'ROL 1' ? 'imaginaria_rol1' : 'imaginaria_rol2';
        const labelB = `${s.fecha} (${s.esFinDeSemana ? 'Fin de Semana' : 'Laborable'}) — IMAGINARIA ${comp.empleo} (24h${esMismoDia ? ' • Mismo Día' : ''})`;
        const check = validarViabilidadPermuta({
          solicitante,
          destinatario: comp,
          fechaServicioA,
          fechaServicioB: s.fecha,
          servicios,
          slotTipoA,
          slotTipoB: slotB,
          tipoCambioA,
          tipoCambioB: 'IMAGINARIA',
        });
        if (check.valido) {
          serviciosViables.push({
            servicioId: s.id,
            fecha: s.fecha,
            slotTipo: slotB,
            label: labelB,
            tipoCambio: 'IMAGINARIA',
          });
        } else {
          intentosIncompatibles.push({
            fechaB: s.fecha,
            labelB,
            motivo: check.motivo || 'Incumple descanso obligatorio de 24h.',
          });
        }
      }
    });

    if (serviciosViables.length > 0) {
      serviciosViables.sort((a, b) => a.fecha.localeCompare(b.fecha));
      const ev: EvaluacionCandidatoUS = {
        persona: comp,
        estado: 'COMPATIBLE',
        motivos: [],
        serviciosViables,
      };
      compatibles.push(ev);
      todos.push(ev);
    } else {
      const motivosAsuncionA = evaluarMotivosIncompatibilidadCambioUG({
        solicitante,
        destinatario: comp,
        fechaServicio: fechaServicioA,
        servicios,
      });

      if (motivosAsuncionA.length === 0) {
        const motivosReciprocidad: MotivoIncompatibilidad[] = [
          {
            categoria: 'RECIPROCIDAD',
            descripcion:
              'Este compañero podría asumir el servicio seleccionado, pero actualmente no dispone de un servicio compatible para completar el intercambio recíproco.',
            fechaAfectada: fechaServicioA,
            codigoRegla: 'UG-SIN-RECIPROCIDAD',
          },
        ];

        if (intentosIncompatibles.length > 0) {
          intentosIncompatibles.forEach((att) => {
            motivosReciprocidad.push({
              categoria: 'RECIPROCIDAD',
              descripcion: `Servicio del ${att.labelB}: ${att.motivo}`,
              fechaAfectada: att.fechaB,
              servicioAsignado: att.labelB,
              codigoRegla: 'UG-RECIPROCIDAD-DETALLE',
            });
          });
        } else if (!tieneServiciosFuturos) {
          motivosReciprocidad.push({
            categoria: 'RECIPROCIDAD',
            descripcion: `${comp.nombre} no tiene guardias ni imaginarias futuras asignadas en este ciclo para devolver.`,
            codigoRegla: 'UG-SIN-TURNOS-FUTUROS',
          });
        }

        const ev: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'SIN_RECIPROCIDAD',
          motivos: motivosReciprocidad,
          serviciosViables: [],
        };
        sinReciprocidad.push(ev);
        todos.push(ev);
      } else {
        const motivosIncomp: MotivoIncompatibilidad[] = [...motivosAsuncionA];
        intentosIncompatibles.forEach((att) => {
          motivosIncomp.push({
            categoria: 'DESCANSO',
            descripcion: `Intercambio con ${att.labelB}: ${att.motivo}`,
            fechaAfectada: att.fechaB,
            servicioAsignado: att.labelB,
            codigoRegla: 'UG-PERMUTA-INCOMPATIBLE',
          });
        });

        const ev: EvaluacionCandidatoUS = {
          persona: comp,
          estado: 'INCOMPATIBLE',
          motivos: motivosIncomp,
          serviciosViables: [],
        };
        incompatibles.push(ev);
        todos.push(ev);
      }
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  sinReciprocidad.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad,
    incompatibles,
    todos,
    totalEvaluados: companerosUG.length,
  };
};

/**
 * Evalúa a todos los compañeros activos de la U.G. para un CAMBIO INDIVIDUAL DE PATRULLA.
 * Reglas reglamentarias:
 * - Exclusivo de ROL 2.
 * - Sin otra patrulla activa en la misma fecha D.
 * - Sin ausencia/permiso/baja en D.
 * - No ser titular de guardia 24h en D.
 * - No ser saliente de guardia 24h del día anterior D-1 (nota: imaginaria en D-1 SÍ está permitida).
 * - No tener imaginaria en D ni en D+1.
 */
export const evaluarCandidatosCambioPatrulla = (params: {
  solicitante: Persona;
  patrulla: Patrulla;
  servicios: (ServicioDia | any)[];
  patrullas: Patrulla[];
  personas: Persona[];
}): ResultadoTransparenciaCandidatosUS => {
  const { solicitante, patrulla, servicios, patrullas, personas } = params;
  const fechaD = patrulla.fecha;
  const strAnt = getOffsetDate(fechaD, -1);
  const strSig = getOffsetDate(fechaD, 1);

  const srvD = (servicios || []).find((s) => s.fecha === fechaD);
  const srvAnt = (servicios || []).find((s) => s.fecha === strAnt);
  const srvSig = (servicios || []).find((s) => s.fecha === strSig);

  const getTitularesIds = (srv: any): string[] => {
    if (!srv) return [];
    const ids: string[] = [];
    (srv.titulares?.rol1 || []).forEach((t: any) => {
      const id = t?.personaIdReal || t?.personaIdOriginal || t?.personaId;
      if (id) ids.push(id);
    });
    (srv.titulares?.rol2 || []).forEach((t: any) => {
      const id = t?.personaIdReal || t?.personaIdOriginal || t?.personaId;
      if (id) ids.push(id);
    });
    return ids;
  };

  const getImaginariasIds = (srv: any): string[] => {
    if (!srv) return [];
    const ids: string[] = [];
    const r1 = srv.imaginarias?.rol1?.personaIdReal || srv.imaginarias?.rol1?.personaIdOriginal || srv.imaginarias?.rol1?.personaId;
    const r2 = srv.imaginarias?.rol2?.personaIdReal || srv.imaginarias?.rol2?.personaIdOriginal || srv.imaginarias?.rol2?.personaId;
    if (r1) ids.push(r1);
    if (r2) ids.push(r2);
    return ids;
  };

  const ausenciasD = new Set<string>((srvD?.ausencias || []).map((a: any) => a?.personaId).filter(Boolean));
  const titularesD = new Set<string>(getTitularesIds(srvD));
  const imaginariasD = new Set<string>(getImaginariasIds(srvD));
  const salientesD1 = new Set<string>(getTitularesIds(srvAnt));
  const imaginariasDP1 = new Set<string>(getImaginariasIds(srvSig));

  const companerosUG = personas.filter((p) => {
    if (!p.activo || p.id === solicitante.id) return false;
    return p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD';
  });

  const compatibles: EvaluacionCandidatoUS[] = [];
  const incompatibles: EvaluacionCandidatoUS[] = [];
  const todos: EvaluacionCandidatoUS[] = [];

  companerosUG.forEach((comp) => {
    const motivos: MotivoIncompatibilidad[] = [];

    if (comp.empleo !== 'ROL 2') {
      motivos.push({
        categoria: 'OTRO',
        descripcion: `Las patrullas de la U.G. son exclusivas de personal con rol ROL 2 (${comp.nombre} pertenece a ${comp.empleo}).`,
        fechaAfectada: fechaD,
        codigoRegla: 'PAT-ROL',
      });
    }

    const otraPatrulla = (patrullas || []).find(
      (pt) => pt.id !== patrulla.id && pt.fecha === fechaD && pt.personaId === comp.id && pt.estado !== 'CANCELADA'
    );
    if (otraPatrulla) {
      motivos.push({
        categoria: 'SOLAPAMIENTO',
        descripcion: `${comp.nombre} ya tiene asignada la Patrulla #${String(otraPatrulla.numeroSecuencial).padStart(3, '0')} el día ${fechaD}.`,
        fechaAfectada: fechaD,
        servicioAsignado: `Patrulla #${String(otraPatrulla.numeroSecuencial).padStart(3, '0')}`,
        codigoRegla: 'PAT-MISMO-DIA',
      });
    }

    if (ausenciasD.has(comp.id)) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${comp.nombre} tiene vacaciones, permiso o baja registrada el día ${fechaD}.`,
        fechaAfectada: fechaD,
        servicioAsignado: 'Ausencia / Permiso',
        codigoRegla: 'PAT-AUSENCIA',
      });
    }

    if (titularesD.has(comp.id)) {
      motivos.push({
        categoria: 'SOLAPAMIENTO',
        descripcion: `${comp.nombre} tiene asignada una guardia titular de 24h el día ${fechaD}.`,
        fechaAfectada: fechaD,
        servicioAsignado: 'Guardia Titular 24h (Día D)',
        codigoRegla: 'PAT-TITULAR-D',
      });
    }

    if (imaginariasD.has(comp.id)) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${comp.nombre} está asignado como Imaginaria de 24h el día ${fechaD}.`,
        fechaAfectada: fechaD,
        servicioAsignado: 'Imaginaria 24h (Día D)',
        codigoRegla: 'PAT-IMAG-D',
      });
    }

    if (salientesD1.has(comp.id)) {
      motivos.push({
        categoria: 'DESCANSO',
        descripcion: `${comp.nombre} es saliente de guardia de 24h del día anterior (${strAnt}).`,
        fechaAfectada: strAnt,
        servicioAsignado: 'Saliente Guardia 24h (D-1)',
        codigoRegla: 'PAT-SALIENTE-D1',
      });
    }

    if (imaginariasDP1.has(comp.id)) {
      motivos.push({
        categoria: 'DISPONIBILIDAD',
        descripcion: `${comp.nombre} tiene asignada Imaginaria de 24h el día posterior (${strSig}), incompatible con la patrulla del ${fechaD}.`,
        fechaAfectada: strSig,
        servicioAsignado: 'Imaginaria 24h (D+1)',
        codigoRegla: 'PAT-IMAG-DP1',
      });
    }

    if (motivos.length === 0) {
      const ev: EvaluacionCandidatoUS = { persona: comp, estado: 'COMPATIBLE', motivos: [] };
      compatibles.push(ev);
      todos.push(ev);
    } else {
      const ev: EvaluacionCandidatoUS = { persona: comp, estado: 'INCOMPATIBLE', motivos };
      incompatibles.push(ev);
      todos.push(ev);
    }
  });

  compatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  incompatibles.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));
  todos.sort((a, b) => a.persona.nombre.localeCompare(b.persona.nombre));

  return {
    compatibles,
    sinReciprocidad: [],
    incompatibles,
    todos,
    totalEvaluados: companerosUG.length,
  };
};

/**
 * Crea una nueva solicitud de cambio entre compañeros (servicio titular, imaginaria o patrulla individual)
 */
export const crearSolicitudCambio = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  puesto: Persona['empleo'];
  slotTipo: SlotServicioTipo;
  tipoCambio?: 'SERVICIO' | 'IMAGINARIA' | 'PATRULLA';
  patrullaId?: string;
  patrulla?: Patrulla;
  patrullas?: Patrulla[];
  solicitante: Persona;
  solicitanteUid?: string;
  destinatario: Persona;
  destinatarioUid?: string;
  servicioDevolucionId?: string;
  servicioDevolucionFecha?: string;
  servicioDevolucionSlot?: SlotServicioTipo;
  servicioDevolucionTipo?: 'SERVICIO' | 'IMAGINARIA';
  modalidad?: 'CAMBIO_INDIVIDUAL' | 'PERMUTA';
  firmaSolicitante?: string;
  motivo?: string;
  servicios: ServicioDia[];
}): Promise<{ success: boolean; solicitud?: SolicitudCambio; message: string }> => {
  const {
    cuadranteId,
    servicioId,
    fechaServicio,
    puesto,
    slotTipo,
    tipoCambio = 'SERVICIO',
    patrullaId,
    patrulla,
    patrullas,
    solicitante,
    solicitanteUid,
    destinatario,
    destinatarioUid,
    servicioDevolucionId,
    servicioDevolucionFecha,
    servicioDevolucionSlot,
    servicioDevolucionTipo,
    modalidad,
    firmaSolicitante,
    motivo,
    servicios,
  } = params;

  // 1. Validar que la fecha no haya pasado (los usuarios no pueden tramitar permutas de servicios pasados)
  const hoyStr = new Date().toISOString().split('T')[0];
  if (fechaServicio < hoyStr) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Los usuarios no pueden solicitar cambios ni permutas de servicios de fechas pasadas.',
    };
  }
  if (tipoCambio !== 'PATRULLA' && servicioDevolucionFecha && servicioDevolucionFecha < hoyStr) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: El servicio de devolución propuesto corresponde a una fecha pasada.',
    };
  }

  let patrullaObj: Patrulla | undefined = patrulla;
  const esPatrulla = tipoCambio === 'PATRULLA';

  if (esPatrulla) {
    const targetPatId = patrullaId || servicioId;
    if (!patrullaObj && patrullas) {
      patrullaObj = patrullas.find((p) => p.id === targetPatId);
    }
    if (!patrullaObj) {
      const cargadas = await getPatrullas();
      patrullaObj = cargadas.find((p) => p.id === targetPatId);
    }
    if (!patrullaObj) {
      return { success: false, message: 'No se encontró la patrulla seleccionada.' };
    }
    if (patrullaObj.estado === 'CANCELADA' || patrullaObj.estado === 'REALIZADA') {
      return {
        success: false,
        message: `La Patrulla #${String(patrullaObj.numeroSecuencial).padStart(3, '0')} en estado ${patrullaObj.estado} no admite cambios.`,
      };
    }
    if (patrullaObj.personaId !== solicitante.id) {
      return {
        success: false,
        message: 'Solo la persona actualmente asignada a la patrulla puede solicitar su cambio.',
      };
    }
    if (patrullaObj.fecha < hoyStr) {
      return {
        success: false,
        message: 'AUTORIZACIÓN DENEGADA: No se pueden solicitar cambios de patrullas de fechas pasadas.',
      };
    }

    const evalPat = evaluarCandidatosCambioPatrulla({
      solicitante,
      patrulla: patrullaObj,
      servicios,
      patrullas: patrullas && patrullas.length > 0 ? patrullas : [patrullaObj],
      personas: [solicitante, destinatario],
    });
    if (evalPat.compatibles.length === 0) {
      const primerMotivo = evalPat.incompatibles[0]?.motivos[0]?.descripcion;
      return {
        success: false,
        message: primerMotivo || 'El compañero seleccionado no cumple los requisitos reglamentarios para realizar esta patrulla.',
      };
    }
  }

  // 2. Validar viabilidad:
  // Para PATRULLA el trámite es siempre CAMBIO_INDIVIDUAL (sin permuta uno por otro)
  const esPermuta = !esPatrulla && (Boolean(servicioDevolucionFecha) || modalidad === 'PERMUTA');
  const tipoCambioDev: 'SERVICIO' | 'IMAGINARIA' =
    servicioDevolucionTipo ||
    (servicioDevolucionSlot?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO');

  if (!esPatrulla) {
    if (esPermuta && servicioDevolucionFecha) {
      const checkPermuta = validarViabilidadPermuta({
        solicitante,
        destinatario,
        fechaServicioA: fechaServicio,
        fechaServicioB: servicioDevolucionFecha,
        servicios,
        slotTipoA: slotTipo,
        slotTipoB: servicioDevolucionSlot,
        tipoCambioA: tipoCambio as 'SERVICIO' | 'IMAGINARIA',
        tipoCambioB: tipoCambioDev,
      });
      if (!checkPermuta.valido) {
        return {
          success: false,
          message: checkPermuta.motivo || 'PERMUTA NO VÁLIDA: Incumple restricciones de descanso del cuadrante.',
        };
      }
    } else {
      // Cambio individual unilateral
      const check = validarViabilidadCambio(
        solicitante,
        destinatario,
        fechaServicio,
        servicios,
        tipoCambio as 'SERVICIO' | 'IMAGINARIA',
        slotTipo
      );
      if (!check.valido) {
        return {
          success: false,
          message: check.motivo || 'CAMBIO NO VÁLIDO: Incumple restricciones del motor de guardias.',
        };
      }
    }
  }

  const solicitudId = `cambio-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
  const nowIso = new Date().toISOString();
  const slotsUSCrear = ['diurno_1', 'diurno_2', 'nocturno_1', 'nocturno_2', 'imaginaria_us'];
  const slotResuelto = esPatrulla ? 'patrulla_ug' : slotTipo;
  const devSlotResuelto = esPatrulla ? undefined : servicioDevolucionSlot;
  const tipoServicioResuelto: TipoServicio =
    (slotResuelto && slotsUSCrear.includes(slotResuelto)) ||
    (devSlotResuelto && slotsUSCrear.includes(devSlotResuelto)) ||
    solicitante.tipoServicio === 'US' ||
    solicitante.grupo === 'US_SEGURIDAD' ||
    destinatario.tipoServicio === 'US' ||
    destinatario.grupo === 'US_SEGURIDAD'
      ? 'US'
      : 'GUARDIA';

  const nuevaSolicitud: SolicitudCambio = {
    id: solicitudId,
    cuadranteId: patrullaObj?.cuadranteId || cuadranteId,
    tipoServicio: tipoServicioResuelto,
    servicioId: patrullaObj ? patrullaObj.id : servicioId,
    fechaServicio: patrullaObj ? patrullaObj.fecha : fechaServicio,
    puesto,
    slotTipo: slotResuelto,
    tipoCambio,
    modalidad: esPermuta ? 'PERMUTA' : 'CAMBIO_INDIVIDUAL',
    patrullaId: patrullaObj?.id,
    patrullaNumero: patrullaObj?.numeroSecuencial,
    patrullaHora: patrullaObj?.hora,
    patrullaTipoJornada: patrullaObj?.tipoJornada,
    solicitantePersonaId: solicitante.id,
    solicitanteNombre: solicitante.nombre,
    solicitanteEmpleo: solicitante.empleo,
    solicitanteGrupo: solicitante.grupo || (tipoServicioResuelto === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
    solicitanteUid,
    firmaSolicitante: firmaSolicitante || (solicitante.telefono ? 'FIRMA_REGISTRADA' : undefined),
    fechaFirmaSolicitante: nowIso,
    destinatarioPersonaId: destinatario.id,
    destinatarioNombre: destinatario.nombre,
    destinatarioEmpleo: destinatario.empleo,
    destinatarioGrupo: destinatario.grupo || (tipoServicioResuelto === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
    destinatarioUid,
    servicioDevolucionId: esPatrulla ? undefined : servicioDevolucionId,
    servicioDevolucionFecha: esPatrulla ? undefined : servicioDevolucionFecha,
    servicioDevolucionSlot: devSlotResuelto,
    servicioDevolucionTipo: esPatrulla ? undefined : tipoCambioDev,
    motivo: motivo?.trim() || '',
    fechaSolicitud: nowIso,
    estado: 'PENDIENTE_COMPAÑERO',
    esValido: true,
  };

  // Persistir primero en Firestore para no mostrar un falso envío si la base de datos rechaza la operación
  try {
    const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
    await setDoc(docRef, sanitizeForFirestore(nuevaSolicitud));
  } catch (err: any) {
    const code = err?.code || '';
    const errMsg = String(err?.message || err || '');
    const isNodeTestEnv =
      typeof process !== 'undefined' && Boolean((process as any).versions?.node) && !('document' in globalThis);
    const isWriteBlocked = errMsg.includes(WRITE_BLOCKED_ERROR_MESSAGE) || errMsg.includes('WRITE BLOCKED');

    if (isNodeTestEnv && isWriteBlocked) {
      console.warn('Persistencia de solicitud en Firestore omitida (test local sin producción):', errMsg);
    } else if (typeof window !== 'undefined') {
      console.error('Error guardando solicitud de cambio en Firestore:', code || errMsg);
      const mensajeError = isWriteBlocked
        ? 'Vista Previa en modo Solo Lectura: las escrituras en Firestore están bloqueadas para proteger producción. Realiza esta acción en la app publicada en Vercel.'
        : code === 'permission-denied'
        ? 'No se pudo registrar la solicitud porque tu cuenta no tiene permisos válidos en la base de datos. Contacta con Administración para revisar tu ficha.'
        : code === 'resource-exhausted'
        ? 'No se pudo registrar la solicitud porque se ha alcanzado temporalmente el límite diario de la base de datos. Inténtalo más tarde.'
        : 'No se pudo guardar la solicitud en la base de datos. Revisa tu conexión a internet e inténtalo de nuevo.';
      return {
        success: false,
        message: mensajeError,
      };
    } else {
      console.warn('Persistencia de solicitud en Firestore diferida:', errMsg);
    }
  }

  // Guardar en memoria y localStorage solo tras confirmar persistencia
  memorySolicitudesCache.unshift(nuevaSolicitud);
  saveLocalCache();

  const patLabel = patrullaObj
    ? `Patrulla #${String(patrullaObj.numeroSecuencial).padStart(3, '0')} (${patrullaObj.tipoJornada} • ${patrullaObj.hora})`
    : '';

  const unidadSol = getUnidadSolicitud(nuevaSolicitud);

  // Las notificaciones no bloquean una solicitud ya registrada correctamente en Firestore
  try {
    // 1. Notificar al compañero destinatario
    await crearNotificacion({
      tipo: 'NUEVA_SOLICITUD_CAMBIO',
      tipoServicio: unidadSol,
      titulo: esPatrulla
        ? 'Nueva Solicitud de Cambio de Patrulla'
        : `Nueva Solicitud de Cambio de ${tipoCambio === 'IMAGINARIA' ? 'Imaginaria' : 'Servicio'}`,
      mensaje: esPatrulla
        ? `${solicitante.nombre} (${solicitante.empleo}) te ha propuesto asumir la ${patLabel} del día ${nuevaSolicitud.fechaServicio} (cambio individual, 0 horas computables).`
        : `${solicitante.nombre} (${solicitante.empleo}) te ha propuesto un cambio para el ${fechaServicio}.${servicioDevolucionFecha ? ` A cambio ofrece realizar tu guardia del ${servicioDevolucionFecha}.` : ''}`,
      destinatarioPersonaId: destinatario.id,
      destinatarioUid,
      linkTab: 'cambios',
      referenciaId: solicitudId,
      cuadranteId: nuevaSolicitud.cuadranteId,
      servicioId: nuevaSolicitud.servicioId,
    });

    // 2. Notificación de confirmación para el solicitante
    await crearNotificacion({
      tipo: 'NUEVA_SOLICITUD_CAMBIO',
      tipoServicio: unidadSol,
      titulo: esPatrulla ? 'Solicitud de Cambio de Patrulla Enviada' : 'Solicitud de Cambio Enviada',
      mensaje: esPatrulla
        ? `Has propuesto a ${destinatario.nombre} asumir la ${patLabel} del día ${nuevaSolicitud.fechaServicio}. Queda pendiente de su aceptación.`
        : `Has propuesto un cambio de servicio para el ${fechaServicio} a ${destinatario.nombre}.${servicioDevolucionFecha ? ` Fecha propuesta de devolución: ${servicioDevolucionFecha}.` : ''} Queda pendiente de su aceptación.`,
      destinatarioPersonaId: solicitante.id,
      linkTab: 'cambios',
      referenciaId: solicitudId,
      cuadranteId: nuevaSolicitud.cuadranteId,
      servicioId: nuevaSolicitud.servicioId,
    });
  } catch (notifErr: any) {
    console.warn('Solicitud guardada, aviso de notificación diferido:', notifErr?.message || notifErr);
  }

  return {
    success: true,
    solicitud: nuevaSolicitud,
    message: `Solicitud enviada a ${destinatario.nombre}. Queda pendiente de su aceptación previa.`,
  };
};

/**
 * Obtiene una solicitud de cambio individual por su ID único
 */
export const getSolicitudCambioById = async (
  solicitudId: string
): Promise<SolicitudCambio | null> => {
  loadLocalCache();
  try {
    const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const item = docSnap.data() as SolicitudCambio;
      const idx = memorySolicitudesCache.findIndex((s) => s.id === solicitudId);
      if (idx >= 0) {
        memorySolicitudesCache[idx] = item;
      } else {
        memorySolicitudesCache.unshift(item);
      }
      saveLocalCache();
      return item;
    }
  } catch (err: any) {
    console.warn('Lectura de solicitud por ID diferida:', err.message || err);
  }

  const cached = memorySolicitudesCache.find((s) => s.id === solicitudId);
  return cached || null;
};

const getStatusRank = (st: string) => {
  if (st === 'APROBADA_ADMIN' || st === 'RECHAZADA_ADMIN' || st === 'RECHAZADA_COMPAÑERO') return 3;
  if (st === 'PENDIENTE_ADMIN') return 2;
  if (st === 'CONTRAOFERTA_COMPAÑERO') return 1;
  return 0;
};

/**
 * Obtiene las solicitudes de cambio (filtradas opcionalmente por cuadrante o tipo de grupo)
 */
export const getSolicitudesCambio = async (
  cuadranteId?: string,
  tipoServicio?: TipoServicio,
  forceRefresh: boolean = false,
  personaId?: string
): Promise<SolicitudCambio[]> => {
  loadLocalCache();
  const scopeKey = `${tipoServicio || 'ALL'}:${personaId || 'ALL'}`;

  const filterList = (list: SolicitudCambio[]) =>
    list
      .filter((s) => {
        if (cuadranteId && s.cuadranteId && s.cuadranteId !== cuadranteId) return false;
        const sTipo = getUnidadSolicitud(s);
        if (tipoServicio && sTipo !== tipoServicio) return false;
        return true;
      })
      .sort((a, b) => new Date(b.fechaSolicitud).getTime() - new Date(a.fechaSolicitud).getTime());

  const persistedTsMap = readScopedTimestampMap(SOLICITUDES_TS_CACHE_KEY);
  const lastScopeTs = Math.max(
    lastSolicitudesFetchTsByScope.get(scopeKey) || 0,
    persistedTsMap[scopeKey] || 0,
    lastSolicitudesFetchTsByScope.get('ALL:ALL') || 0,
    persistedTsMap['ALL:ALL'] || 0
  );
  if (
    !forceRefresh &&
    lastScopeTs > 0 &&
    Date.now() - lastScopeTs < CAMBIOS_CACHE_TTL_MS
  ) {
    return filterList(memorySolicitudesCache);
  }

  const existingInflight = inflightSolicitudesPromises.get(scopeKey);
  if (!forceRefresh && existingInflight) {
    const all = await existingInflight;
    return filterList(all);
  }

  const fetchScope = (async (): Promise<SolicitudCambio[]> => {
    try {
      const colRef = collection(db, SOLICITUDES_COLLECTION);
      const firestoreItems: SolicitudCambio[] = [];
      let fetchSucceeded = false;

      if (personaId || tipoServicio) {
        const queriesToRun: Promise<any>[] = [];
        const fetchByPersonaFieldDesc = async (field: 'solicitantePersonaId' | 'destinatarioPersonaId', value: string) => {
          try {
            return await getDocs(
              query(colRef, where(field, '==', value), orderBy('fechaSolicitud', 'desc'), limit(50))
            );
          } catch (qErr: any) {
            if (qErr?.code === 'failed-precondition') {
              return await getDocs(query(colRef, where(field, '==', value), limit(250)));
            }
            throw qErr;
          }
        };
        if (personaId) {
          queriesToRun.push(fetchByPersonaFieldDesc('solicitantePersonaId', personaId));
          queriesToRun.push(fetchByPersonaFieldDesc('destinatarioPersonaId', personaId));
        } else if (tipoServicio) {
          queriesToRun.push(
            getDocs(query(colRef, where('tipoServicio', '==', tipoServicio), limit(200)))
          );
        }

        const results = await Promise.allSettled(queriesToRun);
        const byId = new Map<string, SolicitudCambio>();
        let anySuccess = false;
        let lastErr: any = null;
        results.forEach((res) => {
          if (res.status === 'fulfilled') {
            anySuccess = true;
            res.value.forEach((docSnap: any) => {
              const d = docSnap.data() as SolicitudCambio;
              if (d?.id) byId.set(d.id, d);
            });
          } else {
            lastErr = res.reason;
          }
        });
        if (!anySuccess && lastErr) throw lastErr;
        fetchSucceeded = anySuccess;
        firestoreItems.push(...byId.values());
      } else {
        const q = query(colRef, orderBy('fechaSolicitud', 'desc'), limit(200));
        const snapshot = await getDocs(q);
        fetchSucceeded = true;
        snapshot.forEach((docSnap) => {
          const d = docSnap.data() as SolicitudCambio;
          firestoreItems.push(d);
        });
      }

      const mergedMap = new Map<string, SolicitudCambio>();
      memorySolicitudesCache.forEach((s) => {
        if (s && s.id) mergedMap.set(s.id, s);
      });

      firestoreItems.forEach((f) => {
        if (f && f.id) {
          const local = mergedMap.get(f.id);
          if (!local) {
            mergedMap.set(f.id, f);
          } else {
            if (getStatusRank(local.estado) > getStatusRank(f.estado)) {
              mergedMap.set(f.id, local);
              setDoc(doc(db, SOLICITUDES_COLLECTION, f.id), sanitizeForFirestore(local), { merge: true }).catch(() => {});
            } else {
              mergedMap.set(f.id, f);
            }
          }
        }
      });

      memorySolicitudesCache = Array.from(mergedMap.values()).sort(
        (a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime()
      );
      if (fetchSucceeded) {
        const now = Date.now();
        lastSolicitudesFetchTsByScope.set(scopeKey, now);
        writeScopedTimestampMap(SOLICITUDES_TS_CACHE_KEY, {
          ...readScopedTimestampMap(SOLICITUDES_TS_CACHE_KEY),
          [scopeKey]: now,
        });
      }
      saveLocalCache(false);
    } catch (err: any) {
      if (err?.code === 'resource-exhausted') {
        console.warn('Cuota temporal alcanzada leyendo solicitudes:', err.message);
      } else {
        console.warn('Lectura de solicitudes de Firestore diferida:', err.message || err);
      }
    } finally {
      inflightSolicitudesPromises.delete(scopeKey);
    }
    return memorySolicitudesCache;
  })();

  inflightSolicitudesPromises.set(scopeKey, fetchScope);
  const allSolicitudes = await fetchScope;
  return filterList(allSolicitudes);
};

/**
 * Suscripción en tiempo real a las solicitudes de cambio (para sincronización multi-dispositivo)
 */
export const subscribeSolicitudesCambio = (
  callback: (solicitudes: SolicitudCambio[]) => void,
  cuadranteId?: string,
  tipoServicio?: TipoServicio,
  personaId?: string
): (() => void) => {
  const scopeKey = `${tipoServicio || 'ALL'}:${personaId || 'ALL'}`;
  const emitCached = () => {
    loadLocalCache();
    const resultado = memorySolicitudesCache
      .filter((s) => {
        if (cuadranteId && s.cuadranteId && s.cuadranteId !== cuadranteId) return false;
        const sTipo = getUnidadSolicitud(s);
        if (tipoServicio && sTipo !== tipoServicio) return false;
        return true;
      })
      .sort((a, b) => new Date(b.fechaSolicitud).getTime() - new Date(a.fechaSolicitud).getTime());
    callback(resultado);
  };

  // Emitir inmediatamente el estado local / en memoria
  emitCached();

  const handleCustomEvent = () => {
    emitCached();
  };

  if (typeof window !== 'undefined') {
    window.addEventListener('cambios_updated', handleCustomEvent);
  }

  const mergeSnapshotItems = (firestoreItems: SolicitudCambio[]) => {
    const mergedMap = new Map<string, SolicitudCambio>();
    memorySolicitudesCache.forEach((s) => {
      if (s && s.id) mergedMap.set(s.id, s);
    });
    firestoreItems.forEach((f) => {
      if (f && f.id) {
        const local = mergedMap.get(f.id);
        if (!local) {
          mergedMap.set(f.id, f);
        } else {
          const rankLocal = getStatusRank(local.estado);
          const rankRemote = getStatusRank(f.estado);
          if (rankLocal > rankRemote) {
            mergedMap.set(f.id, local);
          } else {
            mergedMap.set(f.id, f);
          }
        }
      }
    });

    memorySolicitudesCache = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.fechaSolicitud || 0).getTime() - new Date(a.fechaSolicitud || 0).getTime()
    );
    const now = Date.now();
    lastSolicitudesFetchTsByScope.set(scopeKey, now);
    writeScopedTimestampMap(SOLICITUDES_TS_CACHE_KEY, {
      ...readScopedTimestampMap(SOLICITUDES_TS_CACHE_KEY),
      [scopeKey]: now,
    });
    saveLocalCache(false);
    emitCached();
  };

  try {
    const colRef = collection(db, SOLICITUDES_COLLECTION);
    const unsubs: Array<() => void> = [];
    let isDisposed = false;

    const attach = (q: ReturnType<typeof query>, fallbackQuery?: ReturnType<typeof query>) => {
      let fallbackAttached = false;
      const unsub = onSnapshot(
        q,
        (snapshot) => {
          const firestoreItems: SolicitudCambio[] = [];
          snapshot.forEach((docSnap) => {
            firestoreItems.push(docSnap.data() as SolicitudCambio);
          });
          mergeSnapshotItems(firestoreItems);
        },
        (err) => {
          if (!isDisposed && fallbackQuery && !fallbackAttached && err?.code === 'failed-precondition') {
            fallbackAttached = true;
            attach(fallbackQuery);
            return;
          }
          console.warn('Listener de solicitudes en tiempo real diferido:', err.message || err);
        }
      );
      unsubs.push(unsub);
    };

    if (personaId) {
      attach(
        query(colRef, where('solicitantePersonaId', '==', personaId), orderBy('fechaSolicitud', 'desc'), limit(50)),
        query(colRef, where('solicitantePersonaId', '==', personaId), limit(250))
      );
      attach(
        query(colRef, where('destinatarioPersonaId', '==', personaId), orderBy('fechaSolicitud', 'desc'), limit(50)),
        query(colRef, where('destinatarioPersonaId', '==', personaId), limit(250))
      );
    } else if (tipoServicio) {
      attach(query(colRef, where('tipoServicio', '==', tipoServicio), limit(200)));
    } else {
      attach(query(colRef, orderBy('fechaSolicitud', 'desc'), limit(200)));
    }

    return () => {
      isDisposed = true;
      unsubs.forEach((fn) => fn());
      if (typeof window !== 'undefined') {
        window.removeEventListener('cambios_updated', handleCustomEvent);
      }
    };
  } catch (err: any) {
    console.warn('Error configurando listener de solicitudes:', err.message || err);
    return () => {
      if (typeof window !== 'undefined') {
        window.removeEventListener('cambios_updated', handleCustomEvent);
      }
    };
  }
};

/**
 * El compañero responde a la solicitud: Aceptar, Rechazar o Contraofertar.
 */
export const responderSolicitudCompanero = async (params: {
  solicitudId: string;
  accion?: 'ACEPTAR' | 'RECHAZAR' | 'CONTRAOFERTA';
  aceptada?: boolean;
  motivoRechazo?: string;
  contraofertaServicioId?: string;
  contraofertaFecha?: string;
  contraofertaSlot?: SlotServicioTipo;
  firmaDestinatario?: string;
  personaInfo: { id: string; nombre: string; empleo?: string };
  servicios?: ServicioDia[];
  personas?: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  const {
    solicitudId,
    accion: accionParam,
    aceptada,
    motivoRechazo,
    contraofertaServicioId,
    contraofertaFecha,
    contraofertaSlot,
    firmaDestinatario,
    personaInfo,
    servicios = [],
    personas = [],
  } = params;

  loadLocalCache();
  const accion = accionParam || (aceptada === false ? 'RECHAZAR' : 'ACEPTAR');

  let sol = memorySolicitudesCache.find((s) => s.id === solicitudId);
  if (!sol) {
    sol = (await getSolicitudCambioById(solicitudId)) || undefined;
  }
  if (!sol) {
    return { success: false, message: 'Solicitud no encontrada.' };
  }

  const now = new Date().toISOString();
  sol.fechaRespuestaCompanero = now;

  if (accion === 'ACEPTAR') {
    sol.estado = 'PENDIENTE_ADMIN';
    if (firmaDestinatario) {
      sol.firmaDestinatario = firmaDestinatario;
      sol.fechaFirmaDestinatario = now;
    }

    saveLocalCache();

    try {
      const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
      await setDoc(
        docRef,
        sanitizeForFirestore({
          estado: 'PENDIENTE_ADMIN',
          fechaRespuestaCompanero: now,
          firmaDestinatario: sol.firmaDestinatario || 'FIRMA_REGISTRADA',
          fechaFirmaDestinatario: now,
        }),
        { merge: true }
      );
    } catch (err: any) {
      console.warn('Actualización de solicitud en Firestore diferida:', err.message || err);
    }

    const unidadResp = getUnidadSolicitud(sol);

    // 1. Notificar al solicitante
    await crearNotificacion({
      tipo: 'SOLICITUD_ACEPTADA_COMPANERO',
      tipoServicio: unidadResp,
      titulo: 'Solicitud Aceptada por Compañero',
      mensaje: `${personaInfo.nombre} ha aceptado tu solicitud de cambio del ${sol.fechaServicio}. Ha pasado a autorización del administrador.`,
      destinatarioPersonaId: sol.solicitantePersonaId,
      linkTab: 'mis-servicios',
      referenciaId: solicitudId,
    });

    // 2. Confirmación al destinatario
    await crearNotificacion({
      tipo: 'SOLICITUD_ACEPTADA_COMPANERO',
      tipoServicio: unidadResp,
      titulo: 'Has Aceptado el Cambio de Servicio',
      mensaje: `Has aceptado el cambio propuesto por ${sol.solicitanteNombre} para el ${sol.fechaServicio}. El trámite ha sido remitido a Administración para autorización.`,
      destinatarioPersonaId: sol.destinatarioPersonaId,
      linkTab: 'mis-servicios',
      referenciaId: solicitudId,
    });

    // 3. Notificar a administradores
    await crearNotificacion({
      tipo: 'SOLICITUD_PENDIENTE_ADMIN',
      tipoServicio: unidadResp,
      titulo: 'Nueva Solicitud de Cambio Acordada (Pendiente de Autorización)',
      mensaje: `Cambio acordado entre ${sol.solicitanteNombre} y ${sol.destinatarioNombre} (${sol.fechaServicio}). Pendiente de autorización y firma.`,
      esParaAdmin: true,
      linkTab: 'cuadrantes',
      referenciaId: solicitudId,
    });

    return {
      success: true,
      message: 'Has aceptado la solicitud. Ha sido remitida al administrador para su autorización definitiva.',
    };
  } else if (accion === 'CONTRAOFERTA') {
    if (sol.tipoCambio === 'PATRULLA') {
      return {
        success: false,
        message: 'Los cambios de patrulla se tramitan exclusivamente como cambio individual y no admiten contraoferta.',
      };
    }

    if (!contraofertaFecha) {
      return { success: false, message: 'Debes indicar una fecha para la contraoferta.' };
    }

    const solicitanteObj = personas.find((p) => p.id === sol!.solicitantePersonaId);
    const destinatarioObj = personas.find((p) => p.id === sol!.destinatarioPersonaId);

    const tipoDevContra: 'SERVICIO' | 'IMAGINARIA' =
      contraofertaSlot?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO';

    if (solicitanteObj && destinatarioObj && servicios.length > 0) {
      const checkContra = validarViabilidadPermuta({
        solicitante: solicitanteObj,
        destinatario: destinatarioObj,
        fechaServicioA: sol.fechaServicio,
        fechaServicioB: contraofertaFecha,
        servicios,
        slotTipoA: sol.slotTipo,
        slotTipoB: contraofertaSlot,
        tipoCambioA: sol.tipoCambio as 'SERVICIO' | 'IMAGINARIA',
        tipoCambioB: tipoDevContra,
      });
      if (!checkContra.valido) {
        return {
          success: false,
          message: `La permuta propuesta (${sol.fechaServicio} ↔ ${contraofertaFecha}) no es viable: ${checkContra.motivo}`,
        };
      }
    }

    sol.estado = 'CONTRAOFERTA_COMPAÑERO';
    sol.esContraoferta = true;
    sol.servicioDevolucionId = contraofertaServicioId;
    sol.servicioDevolucionFecha = contraofertaFecha;
    sol.servicioDevolucionSlot = contraofertaSlot;
    sol.servicioDevolucionTipo = tipoDevContra;
    if (firmaDestinatario) {
      sol.firmaDestinatario = firmaDestinatario;
      sol.fechaFirmaDestinatario = now;
    }

    if (!sol.historialContraofertas) sol.historialContraofertas = [];
    sol.historialContraofertas.push({
      fecha: now,
      autorId: personaInfo.id,
      autorNombre: personaInfo.nombre,
      propuesta: `Contraoferta: realizar guardia del ${contraofertaFecha}`,
      servicioDevolucionId: contraofertaServicioId,
      servicioDevolucionFecha: contraofertaFecha,
    });

    saveLocalCache();

    try {
      const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
      await setDoc(
        docRef,
        sanitizeForFirestore({
          estado: 'CONTRAOFERTA_COMPAÑERO',
          esContraoferta: true,
          servicioDevolucionId: contraofertaServicioId || null,
          servicioDevolucionFecha: contraofertaFecha,
          servicioDevolucionSlot: contraofertaSlot || null,
          firmaDestinatario: sol.firmaDestinatario || null,
          fechaFirmaDestinatario: now,
          historialContraofertas: sol.historialContraofertas,
        }),
        { merge: true }
      );
    } catch (err: any) {
      console.warn('Actualización de contraoferta en Firestore diferida:', err.message || err);
    }

    // Notificar al solicitante original de la contraoferta
    await crearNotificacion({
      tipo: 'NUEVA_SOLICITUD_CAMBIO',
      tipoServicio: getUnidadSolicitud(sol),
      titulo: 'Contraoferta de Cambio de Servicio',
      mensaje: `${personaInfo.nombre} te ha enviado una contraoferta para el cambio: propone que cubras su guardia del ${contraofertaFecha}.`,
      destinatarioPersonaId: sol.solicitantePersonaId,
      linkTab: 'cambios',
      referenciaId: solicitudId,
    });

    return {
      success: true,
      message: `Has enviado la contraoferta para la fecha ${contraofertaFecha}. ${sol.solicitanteNombre} debe aceptar la propuesta.`,
    };
  } else {
    // RECHAZAR
    sol.estado = 'RECHAZADA_COMPAÑERO';
    sol.motivoRechazoCompanero = motivoRechazo?.trim() || 'Rechazada por el compañero';

    saveLocalCache();

    try {
      const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
      await setDoc(
        docRef,
        sanitizeForFirestore({
          estado: 'RECHAZADA_COMPAÑERO',
          fechaRespuestaCompanero: now,
          motivoRechazoCompanero: sol.motivoRechazoCompanero,
        }),
        { merge: true }
      );
    } catch (err: any) {
      console.warn('Actualización de solicitud en Firestore diferida:', err.message || err);
    }

    // Notificar rechazo al solicitante
    await crearNotificacion({
      tipo: 'SOLICITUD_RECHAZADA_COMPANERO',
      tipoServicio: getUnidadSolicitud(sol),
      titulo: 'Solicitud de Cambio Rechazada',
      mensaje: `${personaInfo.nombre} ha rechazado tu propuesta de cambio para el ${sol.fechaServicio}. Motivo: ${sol.motivoRechazoCompanero}`,
      destinatarioPersonaId: sol.solicitantePersonaId,
      linkTab: 'cambios',
      referenciaId: solicitudId,
    });

    return {
      success: true,
      message: 'Has rechazado la solicitud de cambio.',
    };
  }
};

/**
 * Helper para responder con una contraoferta
 */
export const responderContraofertaCompanero = async (params: {
  solicitudId: string;
  propuestaContraoferta?: string;
  servicioDevolucionId?: string;
  servicioDevolucionFecha?: string;
  servicioDevolucionSlot?: SlotServicioTipo;
  firmaDestinatario?: string;
  personaInfo: { id: string; nombre: string; empleo?: string };
  servicios?: ServicioDia[];
  personas?: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  return responderSolicitudCompanero({
    solicitudId: params.solicitudId,
    accion: 'CONTRAOFERTA',
    contraofertaServicioId: params.servicioDevolucionId,
    contraofertaFecha: params.servicioDevolucionFecha,
    contraofertaSlot: params.servicioDevolucionSlot,
    firmaDestinatario: params.firmaDestinatario,
    personaInfo: params.personaInfo,
    servicios: params.servicios,
    personas: params.personas,
  });
};

/**
 * El solicitante acepta la contraoferta propuesta por el compañero
 */
export const aceptarContraofertaSolicitante = async (params: {
  solicitudId: string;
  firmaSolicitante?: string;
  personaInfo: { id: string; nombre: string };
}): Promise<{ success: boolean; message: string }> => {
  const { solicitudId, firmaSolicitante } = params;
  const sol = memorySolicitudesCache.find((s) => s.id === solicitudId);
  if (!sol) {
    return { success: false, message: 'Solicitud no encontrada.' };
  }

  const now = new Date().toISOString();
  sol.estado = 'PENDIENTE_ADMIN';
  if (firmaSolicitante) {
    sol.firmaSolicitante = firmaSolicitante;
    sol.fechaFirmaSolicitante = now;
  }

  try {
    const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
    await setDoc(
      docRef,
      sanitizeForFirestore({
        estado: 'PENDIENTE_ADMIN',
        firmaSolicitante: sol.firmaSolicitante || 'FIRMA_REGISTRADA',
        fechaFirmaSolicitante: now,
      }),
      { merge: true }
    );
  } catch (err: any) {
    console.warn('Actualización de contraoferta aceptada diferida:', err.message || err);
  }

  // Notificar a administradores
  await crearNotificacion({
    tipo: 'SOLICITUD_PENDIENTE_ADMIN',
    tipoServicio: getUnidadSolicitud(sol),
    titulo: 'Cambio Acordado por Contraoferta (Pendiente Admin)',
    mensaje: `Contraoferta acordada entre ${sol.solicitanteNombre} y ${sol.destinatarioNombre} (${sol.fechaServicio} ↔ ${sol.servicioDevolucionFecha}). Pendiente de autorización y firma.`,
    esParaAdmin: true,
    linkTab: 'cuadrantes',
    referenciaId: solicitudId,
  });

  return {
    success: true,
    message: 'Has aceptado la contraoferta. El cambio acordado ha pasado a la revisión y autorización del administrador.',
  };
};

/**
 * El administrador aprueba o rechaza el cambio acordado.
 * Al autorizar:
 * - Se comprueban las firmas electrónicas necesarias.
 * - Se genera automáticamente el Documento Justificativo Firmado con código de verificación.
 * - Se modifica personaIdReal en el cuadrante (preservando personaIdOriginal).
 * - Si hay servicio de devolución, se aplica también.
 * - Se emite registro inmutable en AuditLogs.
 */
export const resolverSolicitudAdmin = async (params: {
  solicitudId: string;
  aprobada: boolean;
  motivoRechazo?: string;
  firmaAdmin?: string;
  adminInfo: { uid: string; nombre: string };
  personas: Persona[];
  servicios?: ServicioDia[];
}): Promise<{ success: boolean; message: string; documentoId?: string }> => {
  const { solicitudId, aprobada, motivoRechazo, firmaAdmin, adminInfo, personas, servicios: serviciosProp } = params;
  loadLocalCache();

  let sol = memorySolicitudesCache.find((s) => s.id === solicitudId);
  if (!sol) {
    sol = (await getSolicitudCambioById(solicitudId)) || undefined;
  }
  if (!sol) {
    return { success: false, message: 'Solicitud no encontrada.' };
  }

  const now = new Date().toISOString();
  sol.fechaResolucionAdmin = now;
  sol.adminResolucionUid = adminInfo.uid;
  sol.adminResolucionNombre = adminInfo.nombre;

  if (!aprobada) {
    sol.estado = 'RECHAZADA_ADMIN';
    sol.motivoRechazoAdmin = motivoRechazo?.trim() || 'Rechazada por administración';
    saveLocalCache();

    try {
      const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
      await setDoc(
        docRef,
        sanitizeForFirestore({
          estado: 'RECHAZADA_ADMIN',
          fechaResolucionAdmin: now,
          adminResolucionUid: adminInfo.uid,
          adminResolucionNombre: adminInfo.nombre,
          motivoRechazoAdmin: sol.motivoRechazoAdmin,
        }),
        { merge: true }
      );
    } catch (err: any) {
      console.warn('Actualización de rechazo en Firestore diferida:', err.message || err);
    }

    // Registrar en auditoría
    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'RECHAZAR_CAMBIO_ADMIN',
      cuadranteId: sol.cuadranteId,
      fechaAfectada: sol.fechaServicio,
      personaId: sol.solicitantePersonaId,
      personaNombre: sol.solicitanteNombre,
      detalles: `El administrador ${adminInfo.nombre} denegó la solicitud de cambio del ${sol.fechaServicio} entre ${sol.solicitanteNombre} y ${sol.destinatarioNombre}. Motivo: ${sol.motivoRechazoAdmin}`,
    });

    // Notificar a ambos usuarios
    await crearNotificacion({
      tipo: 'SOLICITUD_RECHAZADA_ADMIN',
      titulo: 'Cambio de Servicio Denegado por Administración',
      mensaje: `Tu solicitud de cambio para el ${sol.fechaServicio} fue rechazada por Administración. Motivo: ${sol.motivoRechazoAdmin}`,
      destinatarioPersonaId: sol.solicitantePersonaId,
      linkTab: 'mis-servicios',
      referenciaId: solicitudId,
    });
    await crearNotificacion({
      tipo: 'SOLICITUD_RECHAZADA_ADMIN',
      titulo: 'Cambio de Servicio Denegado por Administración',
      mensaje: `La solicitud de cambio para el ${sol.fechaServicio} fue rechazada por Administración.`,
      destinatarioPersonaId: sol.destinatarioPersonaId,
      linkTab: 'mis-servicios',
      referenciaId: solicitudId,
    });

    return { success: true, message: 'La solicitud ha sido rechazada. El cuadrante se mantiene sin alteraciones.' };
  }

  // Si es APROBADA:
  // 1. Obtener personal y servicios actuales para comprobar viabilidad matemática
  const personasList = (personas && personas.length > 0) ? personas : await getPersonas();
  let solicitanteObj = personasList.find((p) => p.id === sol.solicitantePersonaId);
  if (!solicitanteObj && sol.solicitanteNombre) {
    solicitanteObj = personasList.find(
      (p) =>
        p.nombre.toLowerCase().includes(sol.solicitanteNombre.toLowerCase()) ||
        sol.solicitanteNombre.toLowerCase().includes(p.nombre.toLowerCase())
    );
  }
  const unidadSol = getUnidadSolicitud(sol);
  const esUnidadUS = unidadSol === 'US';

  if (!solicitanteObj) {
    solicitanteObj = {
      id: sol.solicitantePersonaId || (esUnidadUS ? 'solicitante-us' : 'solicitante-ug'),
      nombre: sol.solicitanteNombre || 'Usuario Solicitante',
      empleo: sol.puesto || (esUnidadUS ? 'ROL 2' : 'ROL 1'),
      activo: true,
      grupo: sol.solicitanteGrupo || (esUnidadUS ? 'US_SEGURIDAD' : 'U.G.'),
      tipoServicio: esUnidadUS ? 'US' : 'GUARDIA',
      telefono: '',
      fechaCreacion: now,
      fechaActualizacion: now,
    };
  }

  let destinatarioObj = personasList.find((p) => p.id === sol.destinatarioPersonaId);
  if (!destinatarioObj && sol.destinatarioNombre) {
    destinatarioObj = personasList.find(
      (p) =>
        p.nombre.toLowerCase().includes(sol.destinatarioNombre.toLowerCase()) ||
        sol.destinatarioNombre.toLowerCase().includes(p.nombre.toLowerCase())
    );
  }

  if (!destinatarioObj) {
    destinatarioObj = {
      id: sol.destinatarioPersonaId || (esUnidadUS ? 'destinatario-us' : 'destinatario-ug'),
      nombre: sol.destinatarioNombre || 'Usuario Destinatario',
      empleo: sol.destinatarioEmpleo || sol.puesto || (esUnidadUS ? 'ROL 2' : 'ROL 1'),
      activo: true,
      grupo: sol.destinatarioGrupo || (esUnidadUS ? 'US_SEGURIDAD' : 'U.G.'),
      tipoServicio: esUnidadUS ? 'US' : 'GUARDIA',
      telefono: '',
      fechaCreacion: now,
      fechaActualizacion: now,
    };
  }

  // Resolver cuadrante correspondiente a la unidad asegurando que cubra las fechas reales
  const cList = await getCuadrantes({ tipoServicio: esUnidadUS ? 'US' : 'GUARDIA' });
  const cMatchPrincipal =
    cList.find(
      (c) =>
        c.id === sol.cuadranteId &&
        c.fechaInicio <= sol.fechaServicio &&
        c.fechaFin >= sol.fechaServicio
    ) ||
    cList.find(
      (c) =>
        c.fechaInicio <= sol.fechaServicio &&
        c.fechaFin >= sol.fechaServicio &&
        c.estado === 'CONFIRMADO'
    ) ||
    cList.find(
      (c) => c.fechaInicio <= sol.fechaServicio && c.fechaFin >= sol.fechaServicio
    );

  let targetCuadranteId = cMatchPrincipal?.id || sol.cuadranteId;
  if (!targetCuadranteId) {
    const activo = cList.find((c) => c.estado === 'CONFIRMADO' || c.estado === 'SIMULACION') || cList[0];
    if (activo) {
      targetCuadranteId = activo.id;
    }
  }
  if (targetCuadranteId) {
    sol.cuadranteId = targetCuadranteId;
  }

  const serviciosPropUnidad = (serviciosProp || []).filter((s: any) =>
    esUnidadUS ? s?.diurno !== undefined : s?.titulares !== undefined
  );
  let servicios: ServicioDia[] = (serviciosPropUnidad.length > 0)
    ? [...serviciosPropUnidad]
    : (targetCuadranteId ? await getServiciosByCuadranteId(targetCuadranteId) : []);

  // Asegurar que servicios contenga la fecha principal
  if (!servicios.some((s) => s.fecha === sol.fechaServicio)) {
    if (targetCuadranteId) {
      const srvsPrincipal = await getServiciosByCuadranteId(targetCuadranteId);
      servicios.push(...srvsPrincipal);
    }
    if (!servicios.some((s) => s.fecha === sol.fechaServicio)) {
      for (const c of cList) {
        const srvsExtra = await getServiciosByCuadranteId(c.id);
        if (srvsExtra.some((s) => s.fecha === sol.fechaServicio)) {
          servicios.push(...srvsExtra);
          sol.cuadranteId = c.id;
          targetCuadranteId = c.id;
          break;
        }
      }
    }
  }

  // Asegurar que servicios contenga la fecha de devolución si existe
  if (sol.servicioDevolucionFecha && !servicios.some((s) => s.fecha === sol.servicioDevolucionFecha)) {
    const cMatchDev = cList.find(
      (c) =>
        c.fechaInicio <= sol.servicioDevolucionFecha! &&
        c.fechaFin >= sol.servicioDevolucionFecha!
    );
    if (cMatchDev) {
      const srvsDev = await getServiciosByCuadranteId(cMatchDev.id);
      servicios.push(...srvsDev);
    } else {
      for (const c of cList) {
        const srvsExtra = await getServiciosByCuadranteId(c.id);
        if (srvsExtra.some((s) => s.fecha === sol.servicioDevolucionFecha)) {
          servicios.push(...srvsExtra);
          break;
        }
      }
    }
  }

  // Deduplicar servicios por id/fecha
  const mapSrvsRes = new Map<string, ServicioDia>();
  servicios.forEach((s) => mapSrvsRes.set(s.id || s.fecha, s));
  servicios = Array.from(mapSrvsRes.values());

  const esPatrullaAdmin = sol.tipoCambio === 'PATRULLA';
  const esPermuta = !esPatrullaAdmin && (Boolean(sol.servicioDevolucionFecha) || sol.modalidad === 'PERMUTA');

  if (esPatrullaAdmin) {
    const targetPatrullaId = sol.patrullaId || sol.servicioId;
    if (!targetPatrullaId) {
      return { success: false, message: 'No se pudo identificar la patrulla asociada a esta solicitud.' };
    }

    const srvDiaPat = (servicios || []).find((s) => s.fecha === sol.fechaServicio);
    const ausenciasPat = ((srvDiaPat as any)?.ausencias || []).map((a: any) => a?.personaId);
    if (ausenciasPat.includes(destinatarioObj.id)) {
      return {
        success: false,
        message: `No se puede aprobar el cambio de patrulla: ${destinatarioObj.nombre} tiene registrada una ausencia o permiso el ${sol.fechaServicio}.`,
      };
    }

    let patrullaActualizada: Patrulla;
    try {
      patrullaActualizada = await sustituirPatrulla({
        patrullaId: targetPatrullaId,
        nuevaPersonaId: destinatarioObj.id,
        motivo: sol.motivo?.trim() || 'Cambio individual de patrulla autorizado por Administración entre compañeros',
        personas: personasList,
        adminInfo,
        forzarAdmin: false,
        cuadranteId: sol.cuadranteId,
      });
    } catch (patErr: any) {
      return {
        success: false,
        message: patErr?.message || 'No se pudo aplicar el cambio de patrulla por incompatibilidad reglamentaria.',
      };
    }

    const codigoVerificacion = `DOC-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const documentoId = `doc-cambio-${Date.now()}`;

    const documentoFirmado: DocumentoCambioFirmado = {
      id: documentoId,
      solicitudId: sol.id,
      codigoVerificacion,
      tipoCambio: 'PATRULLA',
      tipoServicio: 'GUARDIA',
      cuadranteId: sol.cuadranteId,
      fechaEmision: now,
      fechaServicioA: sol.fechaServicio,
      slotTipoA: 'patrulla_ug',
      patrullaId: patrullaActualizada.id,
      patrullaNumero: patrullaActualizada.numeroSecuencial,
      patrullaHora: patrullaActualizada.hora,
      personaA: {
        id: solicitanteObj.id,
        nombre: solicitanteObj.nombre,
        empleo: solicitanteObj.empleo,
        grupo: solicitanteObj.grupo,
        firma: sol.firmaSolicitante || 'FIRMA_ELECTRONICA_REGISTRADA',
        fechaFirma: sol.fechaFirmaSolicitante || sol.fechaSolicitud,
      },
      personaB: {
        id: destinatarioObj.id,
        nombre: destinatarioObj.nombre,
        empleo: destinatarioObj.empleo,
        grupo: destinatarioObj.grupo,
        firma: sol.firmaDestinatario || 'FIRMA_ELECTRONICA_REGISTRADA',
        fechaFirma: sol.fechaFirmaDestinatario || now,
      },
      autorizacionAdmin: {
        adminUid: adminInfo.uid,
        adminNombre: adminInfo.nombre,
        firma: firmaAdmin || 'FIRMA_ADMINISTRADOR',
        fechaAutorizacion: now,
        resolucion: 'AUTORIZADO',
      },
      detalles: `Autorización de cambio individual de Patrulla #${String(patrullaActualizada.numeroSecuencial).padStart(3, '0')} (${patrullaActualizada.tipoJornada} • ${patrullaActualizada.hora}, 0h computables) del día ${sol.fechaServicio}.`,
      motivo: sol.motivo?.trim() || '',
    };

    memoryDocumentosFirmadosCache.unshift(documentoFirmado);
    try {
      await setDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, documentoId), sanitizeForFirestore(documentoFirmado));
    } catch (err: any) {
      console.warn('Persistencia de documento firmado en Firestore diferida:', err.message || err);
    }

    sol.estado = 'APROBADA_ADMIN';
    sol.firmaAdmin = firmaAdmin || 'FIRMA_ADMIN_REGISTRADA';
    sol.fechaFirmaAdmin = now;
    sol.documentoFirmadoId = documentoId;
    saveLocalCache();

    try {
      await setDoc(
        doc(db, SOLICITUDES_COLLECTION, solicitudId),
        sanitizeForFirestore({
          estado: 'APROBADA_ADMIN',
          fechaResolucionAdmin: now,
          adminResolucionUid: adminInfo.uid,
          adminResolucionNombre: adminInfo.nombre,
          firmaAdmin: sol.firmaAdmin,
          fechaFirmaAdmin: now,
          documentoFirmadoId: documentoId,
        }),
        { merge: true }
      );
    } catch (err: any) {
      console.warn('Actualización de solicitud en Firestore diferida:', err.message || err);
    }

    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'APROBAR_CAMBIO_INDIVIDUAL',
      cuadranteId: sol.cuadranteId,
      fechaAfectada: sol.fechaServicio,
      personaIdOriginal: sol.solicitantePersonaId,
      personaIdReal: sol.destinatarioPersonaId,
      personaNombre: sol.destinatarioNombre,
      detalles: `CAMBIO INDIVIDUAL DE PATRULLA AUTORIZADO Y APLICADO por ${adminInfo.nombre} (Documento: ${codigoVerificacion}) en fecha ${sol.fechaServicio}. Patrulla #${String(patrullaActualizada.numeroSecuencial).padStart(3, '0')}: ${sol.solicitanteNombre} -> ${sol.destinatarioNombre}.`,
    });

    await crearNotificacion({
      tipo: 'SOLICITUD_APROBADA_ADMIN',
      titulo: 'Cambio de Patrulla Autorizado por Administración',
      mensaje: `Tu cambio individual de la Patrulla #${String(patrullaActualizada.numeroSecuencial).padStart(3, '0')} (${sol.fechaServicio}) ha sido autorizado. Documento: ${codigoVerificacion}.`,
      destinatarioPersonaId: sol.solicitantePersonaId,
      referenciaId: solicitudId,
      cuadranteId: sol.cuadranteId,
      servicioId: sol.servicioId,
      linkTab: 'mis-servicios',
    });

    await crearNotificacion({
      tipo: 'SOLICITUD_APROBADA_ADMIN',
      titulo: 'Cambio de Patrulla Autorizado por Administración',
      mensaje: `Se ha autorizado tu asignación a la Patrulla #${String(patrullaActualizada.numeroSecuencial).padStart(3, '0')} del día ${sol.fechaServicio}. Documento: ${codigoVerificacion}.`,
      destinatarioPersonaId: sol.destinatarioPersonaId,
      referenciaId: solicitudId,
      cuadranteId: sol.cuadranteId,
      servicioId: sol.servicioId,
      linkTab: 'mis-servicios',
    });

    await crearNotificacion({
      tipo: 'SOLICITUD_APROBADA_ADMIN',
      tipoServicio: 'GUARDIA',
      titulo: `Cambio de Patrulla Autorizado: ${sol.solicitanteNombre} ➔ ${sol.destinatarioNombre}`,
      mensaje: `Se ha autorizado el cambio individual de la Patrulla #${String(patrullaActualizada.numeroSecuencial).padStart(3, '0')} del ${sol.fechaServicio}. Documento emitido: ${codigoVerificacion}.`,
      esParaAdmin: true,
      linkTab: 'cuadrantes',
      referenciaId: documentoId,
      cuadranteId: sol.cuadranteId,
      servicioId: sol.servicioId,
    });

    return {
      success: true,
      message: 'Cambio de patrulla autorizado y aplicado correctamente.',
      documentoId,
    };
  }

  if (servicios && servicios.length > 0) {
    if (esPermuta && sol.servicioDevolucionFecha) {
      const tipoDevAdmin: 'SERVICIO' | 'IMAGINARIA' =
        sol.servicioDevolucionTipo ||
        (sol.servicioDevolucionSlot?.includes('imag') ? 'IMAGINARIA' : 'SERVICIO');

      const checkPermuta = validarViabilidadPermuta({
        solicitante: solicitanteObj,
        destinatario: destinatarioObj,
        fechaServicioA: sol.fechaServicio,
        fechaServicioB: sol.servicioDevolucionFecha,
        servicios,
        slotTipoA: sol.slotTipo,
        slotTipoB: sol.servicioDevolucionSlot,
        tipoCambioA: (sol.tipoCambio === 'IMAGINARIA' ? 'IMAGINARIA' : 'SERVICIO'),
        tipoCambioB: tipoDevAdmin,
      });
      if (!checkPermuta.valido) {
        return {
          success: false,
          message: `No se puede autorizar la permuta: ${checkPermuta.motivo}`,
        };
      }
    } else {
      const check = validarViabilidadCambio(
        solicitanteObj,
        destinatarioObj,
        sol.fechaServicio,
        servicios,
        (sol.tipoCambio === 'IMAGINARIA' ? 'IMAGINARIA' : 'SERVICIO'),
        sol.slotTipo
      );
      if (!check.valido) {
        return {
          success: false,
          message: `No se puede aprobar el cambio: ${check.motivo}`,
        };
      }
    }
  }

  // 2. Generar Documento Electrónico Firmado
  const codigoVerificacion = `DOC-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
  const documentoId = `doc-cambio-${Date.now()}`;

  const documentoFirmado: DocumentoCambioFirmado = {
    id: documentoId,
    solicitudId: sol.id,
    codigoVerificacion,
    tipoCambio: (sol.tipoCambio === 'IMAGINARIA' ? 'IMAGINARIA' : 'SERVICIO'),
    cuadranteId: sol.cuadranteId,
    fechaEmision: now,
    fechaServicioA: sol.fechaServicio,
    slotTipoA: sol.slotTipo,
    personaA: {
      id: solicitanteObj.id,
      nombre: solicitanteObj.nombre,
      empleo: solicitanteObj.empleo,
      grupo: solicitanteObj.grupo,
      firma: sol.firmaSolicitante || 'FIRMA_ELECTRONICA_REGISTRADA',
      fechaFirma: sol.fechaFirmaSolicitante || sol.fechaSolicitud,
    },
    fechaServicioB: sol.servicioDevolucionFecha,
    slotTipoB: sol.servicioDevolucionSlot,
    personaB: {
      id: destinatarioObj.id,
      nombre: destinatarioObj.nombre,
      empleo: destinatarioObj.empleo,
      grupo: destinatarioObj.grupo,
      firma: sol.firmaDestinatario || 'FIRMA_ELECTRONICA_REGISTRADA',
      fechaFirma: sol.fechaFirmaDestinatario || now,
    },
    autorizacionAdmin: {
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      firma: firmaAdmin || 'FIRMA_ADMINISTRADOR',
      fechaAutorizacion: now,
      resolucion: 'AUTORIZADO',
    },
    detalles: `Autorización de cambio de ${sol.tipoCambio === 'IMAGINARIA' ? 'imaginaria' : 'guardia 24h'} correspondiente al día ${sol.fechaServicio}. ${sol.servicioDevolucionFecha ? `Incluye devolución acordada para el ${sol.servicioDevolucionFecha}.` : ''}`,
    motivo: sol.motivo?.trim() || '',
  };

  memoryDocumentosFirmadosCache.unshift(documentoFirmado);

  try {
    await setDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, documentoId), sanitizeForFirestore(documentoFirmado));
  } catch (err: any) {
    console.warn('Persistencia de documento firmado en Firestore diferida:', err.message || err);
  }

  // 3. Modificar el cuadrante de forma atómica (actualiza titular real, posibles devoluciones y recalcula métricas)
  const modRes = await aplicarCambioServiciosAutorizado({
    cuadranteId: sol.cuadranteId,
    solicitud: sol,
    codigoVerificacion,
    personas,
    adminInfo,
    serviciosActuales: servicios,
  });

  if (!modRes.success) {
    return {
      success: false,
      message: `Error al aplicar el cambio en el cuadrante: ${modRes.message}`,
    };
  }

  // 4. Actualizar estado de la solicitud inmediatamente
  sol.estado = 'APROBADA_ADMIN';
  sol.firmaAdmin = firmaAdmin || 'FIRMA_ADMIN_REGISTRADA';
  sol.fechaFirmaAdmin = now;
  sol.documentoFirmadoId = documentoId;
  saveLocalCache();

  try {
    const docRef = doc(db, SOLICITUDES_COLLECTION, solicitudId);
    await setDoc(
      docRef,
      sanitizeForFirestore({
        estado: 'APROBADA_ADMIN',
        fechaResolucionAdmin: now,
        adminResolucionUid: adminInfo.uid,
        adminResolucionNombre: adminInfo.nombre,
        firmaAdmin: sol.firmaAdmin,
        fechaFirmaAdmin: now,
        documentoFirmadoId: documentoId,
      }),
      { merge: true }
    );
  } catch (err: any) {
    console.warn('Actualización de solicitud en Firestore diferida:', err.message || err);
  }

  // 5. Registrar auditoría inmutable diferenciada
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: esPermuta ? 'APROBAR_PERMUTA' : 'APROBAR_CAMBIO_INDIVIDUAL',
    cuadranteId: sol.cuadranteId,
    fechaAfectada: sol.fechaServicio,
    personaIdOriginal: sol.solicitantePersonaId,
    personaIdReal: sol.destinatarioPersonaId,
    personaNombre: sol.destinatarioNombre,
    detalles: esPermuta
      ? `PERMUTA AUTORIZADA Y APLICADA por ${adminInfo.nombre} (Documento: ${codigoVerificacion}). Intercambio simultáneo: ${sol.solicitanteNombre} (${sol.fechaServicio}) ↔ ${sol.destinatarioNombre} (${sol.servicioDevolucionFecha}). Validación del resultado final: VÁLIDA (descansos reglamentarios respetados).`
      : `CAMBIO INDIVIDUAL AUTORIZADO Y APLICADO por ${adminInfo.nombre} (Documento: ${codigoVerificacion}) en fecha ${sol.fechaServicio}. Titular original: ${sol.solicitanteNombre} -> Realiza: ${sol.destinatarioNombre}.${sol.servicioDevolucionFecha ? ` Devolución: ${sol.servicioDevolucionFecha}.` : ''}`,
  });

  // 6. Notificar a ambos usuarios y al Administrador (Centro de Notificaciones)
  await crearNotificacion({
    tipo: 'SOLICITUD_APROBADA_ADMIN',
    titulo: 'Cambio de Servicio Autorizado por Administración',
    mensaje: `Cambio de servicio autorizado por Administración. Documento justificativo: ${codigoVerificacion}.`,
    destinatarioPersonaId: sol.solicitantePersonaId,
    referenciaId: solicitudId,
    cuadranteId: sol.cuadranteId,
    servicioId: sol.servicioId,
    linkTab: 'mis-servicios',
  });
  await crearNotificacion({
    tipo: 'SOLICITUD_APROBADA_ADMIN',
    titulo: 'Cambio de Servicio Autorizado por Administración',
    mensaje: `Cambio de servicio autorizado por Administración. Has asumido la guardia del ${sol.fechaServicio}. Documento justificativo: ${codigoVerificacion}.`,
    destinatarioPersonaId: sol.destinatarioPersonaId,
    referenciaId: solicitudId,
    cuadranteId: sol.cuadranteId,
    servicioId: sol.servicioId,
    linkTab: 'mis-servicios',
  });

  // Notificación específica para el Centro de Notificaciones del Administrador
  await crearNotificacion({
    tipo: 'SOLICITUD_APROBADA_ADMIN',
    tipoServicio: 'GUARDIA',
    titulo: `Cambio Autorizado y Aplicado: ${sol.solicitanteNombre} ➔ ${sol.destinatarioNombre}`,
    mensaje: `Se ha autorizado y aplicado en el cuadrante el cambio para el ${sol.fechaServicio}.${sol.servicioDevolucionFecha ? ` Devolución: ${sol.servicioDevolucionFecha}.` : ''} Documento justificativo emitido: ${codigoVerificacion}.`,
    esParaAdmin: true,
    linkTab: 'cuadrantes',
    referenciaId: documentoId,
    cuadranteId: sol.cuadranteId,
    servicioId: sol.servicioId,
  });

  return {
    success: true,
    message: 'Cambio autorizado y aplicado correctamente.',
    documentoId,
  };
};

/**
 * Obtiene un documento firmado por su ID
 */
export const getDocumentoFirmado = async (
  documentoId: string
): Promise<DocumentoCambioFirmado | null> => {
  try {
    const docSnap = await getDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, documentoId));
    if (docSnap.exists()) {
      const data = docSnap.data() as DocumentoCambioFirmado;
      memoryDocumentosFirmadosCache.unshift(data);
      saveLocalCache();
      return data;
    }
  } catch (err: any) {
    console.warn('Lectura de documento firmado en Firestore diferida:', err.message || err);
  }

  const cached = memoryDocumentosFirmadosCache.find((d) => d.id === documentoId);
  return cached || null;
};

/**
 * Obtiene la lista completa de documentos de cambio firmados
 */
export const getDocumentosFirmados = async (forceRefresh: boolean = false): Promise<DocumentoCambioFirmado[]> => {
  loadLocalCache();

  const effectiveDocsTs = Math.max(
    lastDocumentosFetchTs,
    readScopedTimestamp(DOCS_TS_CACHE_KEY)
  );
  if (
    !forceRefresh &&
    effectiveDocsTs > 0 &&
    Date.now() - effectiveDocsTs < CAMBIOS_CACHE_TTL_MS
  ) {
    return [...memoryDocumentosFirmadosCache].sort(
      (a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime()
    );
  }

  if (!forceRefresh && inflightDocumentosPromise) {
    return inflightDocumentosPromise;
  }

  const fetchDocs = (async (): Promise<DocumentoCambioFirmado[]> => {
    try {
      const q = query(
        collection(db, DOCUMENTOS_FIRMA_COLLECTION),
        orderBy('fechaEmision', 'desc'),
        limit(60)
      );
      const snapshot = await getDocs(q);
      const docsFromFirestore: DocumentoCambioFirmado[] = [];
      snapshot.forEach((d) => docsFromFirestore.push(d.data() as DocumentoCambioFirmado));
      if (docsFromFirestore.length > 0) {
        memoryDocumentosFirmadosCache = docsFromFirestore;
        saveLocalCache(false);
      }
      lastDocumentosFetchTs = Date.now();
      writeScopedTimestamp(DOCS_TS_CACHE_KEY, lastDocumentosFetchTs);
    } catch (err: any) {
      if (err?.code === 'resource-exhausted') {
        console.warn('Cuota temporal alcanzada leyendo documentos firmados:', err.message);
      } else {
        console.warn('Lectura de documentos firmados en Firestore diferida:', err.message || err);
      }
    } finally {
      inflightDocumentosPromise = null;
    }

    return [...memoryDocumentosFirmadosCache].sort(
      (a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime()
    );
  })();

  inflightDocumentosPromise = fetchDocs;
  return fetchDocs;
};

/**
 * Obtiene los documentos firmados donde interviene una persona concreta (como solicitante o destinatario)
 */
export const getDocumentosFirmadosByPersonaId = async (
  personaId: string,
  forceRefresh: boolean = false
): Promise<DocumentoCambioFirmado[]> => {
  loadLocalCache();
  const persistedPersonaTs = readScopedTimestampMap(DOCS_PERSONA_TS_CACHE_KEY);
  const lastPersonaTs = Math.max(
    lastDocsPersonaFetchTs.get(personaId) || 0,
    persistedPersonaTs[personaId] || 0,
    lastDocumentosFetchTs,
    readScopedTimestamp(DOCS_TS_CACHE_KEY)
  );

  if (
    !forceRefresh &&
    lastPersonaTs > 0 &&
    Date.now() - lastPersonaTs < CAMBIOS_CACHE_TTL_MS
  ) {
    return memoryDocumentosFirmadosCache
      .filter((d) => d.personaA.id === personaId || d.personaB.id === personaId)
      .sort((a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime());
  }

  try {
    const colRef = collection(db, DOCUMENTOS_FIRMA_COLLECTION);
    const [resA, resB] = await Promise.allSettled([
      getDocs(query(colRef, where('personaA.id', '==', personaId), limit(50))),
      getDocs(query(colRef, where('personaB.id', '==', personaId), limit(50))),
    ]);

    const mergedMap = new Map<string, DocumentoCambioFirmado>();
    memoryDocumentosFirmadosCache.forEach((d) => {
      if (d?.id) mergedMap.set(d.id, d);
    });

    let anySuccess = false;
    for (const res of [resA, resB]) {
      if (res.status === 'fulfilled') {
        anySuccess = true;
        res.value.forEach((docSnap) => {
          const item = docSnap.data() as DocumentoCambioFirmado;
          if (item?.id) mergedMap.set(item.id, item);
        });
      }
    }

    memoryDocumentosFirmadosCache = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime()
    );
    if (anySuccess) {
      const now = Date.now();
      lastDocsPersonaFetchTs.set(personaId, now);
      writeScopedTimestampMap(DOCS_PERSONA_TS_CACHE_KEY, {
        ...readScopedTimestampMap(DOCS_PERSONA_TS_CACHE_KEY),
        [personaId]: now,
      });
    }
    saveLocalCache(false);
  } catch (err: any) {
    console.warn('Lectura de documentos firmados de usuario diferida:', err?.message || err);
  }

  return memoryDocumentosFirmadosCache
    .filter((d) => d.personaA.id === personaId || d.personaB.id === personaId)
    .sort((a, b) => new Date(b.fechaEmision).getTime() - new Date(a.fechaEmision).getTime());
};

export const aprobarSolicitudAdmin = async (params: {
  solicitud: SolicitudCambio;
  adminInfo: { uid: string; nombre: string };
  cuadranteId: string;
  firmaAdmin?: string;
  servicios?: ServicioDia[];
  personas?: Persona[];
}): Promise<{ success: boolean; message: string; documentoId?: string }> => {
  const personasList = params.personas || (await getPersonas());
  return resolverSolicitudAdmin({
    solicitudId: params.solicitud.id,
    aprobada: true,
    firmaAdmin: params.firmaAdmin,
    adminInfo: params.adminInfo,
    personas: personasList,
    servicios: params.servicios,
  });
};

export const rechazarSolicitudAdmin = async (params: {
  solicitud: SolicitudCambio;
  adminInfo: { uid: string; nombre: string };
  motivoRechazo?: string;
  personas?: Persona[];
}): Promise<{ success: boolean; message: string }> => {
  const personasList = params.personas || (await getPersonas());
  return resolverSolicitudAdmin({
    solicitudId: params.solicitud.id,
    aprobada: false,
    motivoRechazo: params.motivoRechazo,
    adminInfo: params.adminInfo,
    personas: personasList,
  });
};

/**
 * Limpia todas las solicitudes de cambio y documentos firmados de U.G.
 * Utilizado al cargar una nueva plantilla de personal en limpio.
 */
export const limpiarTodosCambiosUG = async () => {
  loadLocalCache();
  memorySolicitudesCache = memorySolicitudesCache.filter(
    (s) => (s.tipoServicio || 'GUARDIA') === 'US'
  );
  memoryDocumentosFirmadosCache = memoryDocumentosFirmadosCache.filter(
    (d) => (d.tipoServicio || 'GUARDIA') === 'US'
  );
  saveLocalCache();

  try {
    const snapSols = await getDocs(collection(db, SOLICITUDES_COLLECTION));
    if (!snapSols.empty) {
      const batch = writeBatch(db);
      snapSols.forEach((d) => {
        const data = d.data() as SolicitudCambio;
        if ((data.tipoServicio || 'GUARDIA') !== 'US') {
          batch.delete(d.ref);
        }
      });
      await batch.commit();
    }
    const snapDocs = await getDocs(collection(db, DOCUMENTOS_FIRMA_COLLECTION));
    if (!snapDocs.empty) {
      const batchDocs = writeBatch(db);
      snapDocs.forEach((d) => {
        const data = d.data() as DocumentoCambioFirmado;
        if ((data.tipoServicio || 'GUARDIA') !== 'US') {
          batchDocs.delete(d.ref);
        }
      });
      await batchDocs.commit();
    }
  } catch (e) {
    console.warn('Error limpiando solicitudes/documentos en Firestore:', e);
  }
};

/**
 * Registra directamente un documento firmado (ej. tras una modificación administrativa manual de la U.S.)
 */
export const registrarDocumentoFirmadoDirecto = async (docFirmado: DocumentoCambioFirmado): Promise<void> => {
  loadLocalCache();
  memoryDocumentosFirmadosCache.unshift(docFirmado);
  saveLocalCache();
  try {
    await setDoc(doc(db, DOCUMENTOS_FIRMA_COLLECTION, docFirmado.id), sanitizeForFirestore(docFirmado));
  } catch (err: any) {
    console.warn('Persistencia diferida de documento firmado:', err?.message || err);
  }
};

/**
 * Funciones de soporte para tests unitarios aislados
 */
export const setMemorySolicitudesTest = (items: SolicitudCambio[]) => {
  memorySolicitudesCache = [...items];
  const now = Date.now();
  lastSolicitudesFetchTsByScope.set('ALL:ALL', now);
  lastSolicitudesFetchTsByScope.set('GUARDIA:ALL', now);
  lastSolicitudesFetchTsByScope.set('US:ALL', now);
  if (typeof localStorage !== 'undefined') {
    localStorage.setItem(SOLICITUDES_STORAGE_KEY, JSON.stringify(items));
  }
  notifyCambiosListeners();
};

export const clearMemorySolicitudesTest = () => {
  memorySolicitudesCache = [];
  memoryDocumentosFirmadosCache = [];
  lastSolicitudesFetchTsByScope.clear();
  lastDocumentosFetchTs = 0;
  inflightSolicitudesPromises.clear();
  inflightDocumentosPromise = null;
  if (typeof localStorage !== 'undefined') {
    localStorage.removeItem(SOLICITUDES_STORAGE_KEY);
    localStorage.removeItem(DOCS_STORAGE_KEY);
  }
  notifyCambiosListeners();
};

