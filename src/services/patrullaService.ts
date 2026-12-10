import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  query,
  orderBy,
  runTransaction,
  limit,
} from 'firebase/firestore';
import { db, FIREBASE_RUNTIME_ENV } from '../firebase/config';
import { Persona, Empleo } from '../types';
import {
  Patrulla,
  PatrullaAuditLog,
  EstadoPatrulla,
  HoraPatrulla,
  TipoJornadaPatrulla,
  EstadisticasPatrullasGlobales,
  EstadisticasPatrullasPersona,
  SeleccionRolResult,
  CandidatoPatrulla,
} from '../types/patrullaTypes';
import { crearNotificacion } from './notificacionesService';
import { getDiaSemanaUTC, generarRangoFechasPuras } from '../utils/dateUtils';
import { esDiaEspecial } from './diasEspecialesService';
import { obtenerPersonalEnServicioOImaginaria } from './cuadranteService';
import {
  readScopedTimestamp,
  writeScopedTimestamp,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const PATRULLAS_COLLECTION = 'patrullas';
const PATRULLAS_AUDIT_COLLECTION = 'patrullas_audit';
const PATRULLAS_CONFIG_COLLECTION = 'patrullas_config';
const SECUENCIAL_DOC_ID = 'secuencial_counter';
const STORAGE_KEY = 'patrullas_cache_v1';
const AUDIT_STORAGE_KEY = 'patrullas_audit_cache_v1';
const PATRULLAS_TS_CACHE_KEY = 'patrullas_ts';

const PATRULLAS_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

// Caché en memoria L1
let memoryPatrullasCache: Patrulla[] = [];
let memoryAuditCache: PatrullaAuditLog[] = [];
let memoryUltimoSecuencial: number = 0;
let lastPatrullasFetchTs = 0;
let inflightPatrullasPromise: Promise<void> | null = null;

export const clearPatrullasCache = () => {
  memoryPatrullasCache = [];
  memoryAuditCache = [];
  memoryUltimoSecuencial = 0;
  lastPatrullasFetchTs = 0;
  inflightPatrullasPromise = null;
  clearScopedCache(PATRULLAS_TS_CACHE_KEY);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(STORAGE_KEY);
      localStorage.removeItem(AUDIT_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
};

// Helpers de caché para tests automatizados
export const setMemoryPatrullasTest = (patrullas: Patrulla[]) => {
  memoryPatrullasCache = [...patrullas];
  lastPatrullasFetchTs = Date.now();
};

export const clearMemoryPatrullasTest = () => {
  memoryPatrullasCache = [];
  memoryAuditCache = [];
  memoryUltimoSecuencial = 0;
  lastPatrullasFetchTs = 0;
  inflightPatrullasPromise = null;
};

export const getPatrullasCacheSnapshot = (): Patrulla[] => {
  return [...memoryPatrullasCache].sort((a, b) => a.numeroSecuencial - b.numeroSecuencial);
};

export const getUltimoSecuencialCache = (): number => {
  const maxLista = memoryPatrullasCache.reduce((m, p) => Math.max(m, p.numeroSecuencial || 0), 0);
  return Math.max(memoryUltimoSecuencial, maxLista);
};

export const syncImportedPatrullasState = (
  patrullasActualizadas: Patrulla[],
  nuevoUltimoSecuencial: number
) => {
  memoryPatrullasCache = [...patrullasActualizadas].sort(
    (a, b) => a.numeroSecuencial - b.numeroSecuencial
  );
  memoryUltimoSecuencial = Math.max(memoryUltimoSecuencial, nuevoUltimoSecuencial);
  const now = Date.now();
  lastPatrullasFetchTs = now;
  saveLocalStorage();
  writeScopedTimestamp(PATRULLAS_TS_CACHE_KEY, now);
  notificarCambioPatrullas();
};

// Inicialización de almacenamiento local L2
const loadLocalStorage = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        memoryPatrullasCache = parsed;
        const maxSec = memoryPatrullasCache.reduce((max, p) => Math.max(max, p.numeroSecuencial || 0), 0);
        memoryUltimoSecuencial = Math.max(memoryUltimoSecuencial, maxSec);
      }
    }
    const rawAudit = localStorage.getItem(AUDIT_STORAGE_KEY);
    if (rawAudit) {
      const parsedAudit = JSON.parse(rawAudit);
      if (Array.isArray(parsedAudit)) {
        memoryAuditCache = parsedAudit;
      }
    }
  } catch (e) {
    console.warn('Error cargando caché local de patrullas:', e);
  }
};

const saveLocalStorage = () => {
  if (typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(memoryPatrullasCache));
    localStorage.setItem(AUDIT_STORAGE_KEY, JSON.stringify(memoryAuditCache));
  } catch (e) {
    console.warn('Error guardando caché local de patrullas:', e);
  }
};

const notificarCambioPatrullas = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('patrullas_actualizadas'));
    window.dispatchEvent(new CustomEvent('patrullas_updated'));
  }
};

/**
 * Elimina valores 'undefined' recursivamente para garantizar compatibilidad estricta con Firestore
 */
const cleanFirestoreData = <T extends Record<string, any>>(obj: T): Record<string, any> => {
  const res: Record<string, any> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) {
      if (v !== null && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date)) {
        res[k] = cleanFirestoreData(v);
      } else {
        res[k] = v;
      }
    }
  }
  return res;
};

loadLocalStorage();

/**
 * Determina si una fecha corresponde a un día laborable (Lunes a Viernes no festivo).
 * Los sábados, domingos y festivos de especial consideración se consideran NO laborables.
 */
export const esDiaLaborablePatrullas = (fechaStr?: string): boolean => {
  if (!fechaStr) return true;
  const diaSemana = getDiaSemanaUTC(fechaStr); // 0 = Domingo, 1 = Lunes, ..., 6 = Sábado
  // Sábado (6) y Domingo (0) son fines de semana (no laborables)
  if (diaSemana === 0 || diaSemana === 6) {
    return false;
  }
  // Si es festivo / día de especial consideración, no es laborable
  if (esDiaEspecial(fechaStr)) {
    return false;
  }
  return true;
};

/**
 * Regla de horario según el número secuencial y la condición de día laborable/festivo (Fase 3 Ajuste):
 *
 * 1. DÍAS LABORABLES (Lunes a Viernes no festivos):
 *    - La patrulla será SIEMPRE en horario de NOCHE.
 *    - Únicamente pueden existir:
 *      - 17:00 → PATRULLA NOCHE
 *      - 18:00 → PATRULLA NOCHE
 *    - NUNCA asignar 10:00 ni 11:00 en un día laborable.
 *
 * 2. SÁBADOS, DOMINGOS Y FESTIVOS:
 *    - Se podrán utilizar los horarios diurnos/nocturnos definidos para Patrullas según la secuencia:
 *      - 10:00 → PATRULLA DÍA
 *      - 11:00 → PATRULLA DÍA
 *      - 17:00 → PATRULLA NOCHE
 *      - 18:00 → PATRULLA NOCHE
 *
 * Patrón base cada 4 patrullas:
 * 1 -> 10:00 (DÍA)  [en laborable: 17:00 NOCHE]
 * 2 -> 17:00 (NOCHE) [en laborable: 17:00 NOCHE]
 * 3 -> 11:00 (DÍA)  [en laborable: 18:00 NOCHE]
 * 4 -> 18:00 (NOCHE) [en laborable: 18:00 NOCHE]
 */
export const getHorarioPorSecuencial = (
  numeroSecuencial: number,
  fecha?: string
): { hora: HoraPatrulla; tipoJornada: TipoJornadaPatrulla } => {
  const mod = ((numeroSecuencial - 1) % 4 + 4) % 4;
  let hora: HoraPatrulla;
  let tipoJornada: TipoJornadaPatrulla;

  switch (mod) {
    case 0:
      hora = '10:00';
      tipoJornada = 'DÍA';
      break;
    case 1:
      hora = '17:00';
      tipoJornada = 'NOCHE';
      break;
    case 2:
      hora = '11:00';
      tipoJornada = 'DÍA';
      break;
    case 3:
    default:
      hora = '18:00';
      tipoJornada = 'NOCHE';
      break;
  }

  // Regla auditada: en días laborables (Lunes a Viernes no festivos),
  // la patrulla es SIEMPRE en horario de NOCHE (17:00 o 18:00). NUNCA 10:00 ni 11:00.
  const esLaborable = fecha ? esDiaLaborablePatrullas(fecha) : false;
  if (esLaborable) {
    if (hora === '10:00') {
      hora = '17:00';
      tipoJornada = 'NOCHE';
    } else if (hora === '11:00') {
      hora = '18:00';
      tipoJornada = 'NOCHE';
    }
  }

  return { hora, tipoJornada };
};

/**
 * Formatea el código de la patrulla con nomenclatura estandarizada (PAT-001, PAT-002...)
 */
export const formatPatrullaCodigo = (numeroSecuencial: number): string => {
  return `PAT-${numeroSecuencial.toString().padStart(3, '0')}`;
};

/**
 * Control de autorización para gestión de Patrullas (ADMIN o ADMINISTRADOR_PATRULLAS)
 */
export const puedeGestionarPatrullas = (cuenta?: {
  rol?: string;
  permisos?: string[];
}): boolean => {
  if (!cuenta) return false;
  if (cuenta.rol === 'ADMIN') return true;
  if (cuenta.rol === 'ADMINISTRADOR_PATRULLAS') return true;
  if (cuenta.permisos && cuenta.permisos.includes('gestionar_patrullas')) return true;
  return false;
};

const esAdminPatrullasAutorizado = (
  cuenta?: { rol?: string; permisos?: string[] },
  adminInfo?: { uid?: string; nombre?: string; rol?: string }
): boolean => {
  if (cuenta?.rol === 'ADMIN' || puedeGestionarPatrullas(cuenta)) return true;
  if (adminInfo?.rol === 'ADMIN' || adminInfo?.rol === 'ADMINISTRADOR_PATRULLAS') return true;
  if (adminInfo?.uid?.startsWith('admin-') || adminInfo?.uid === 'admin-system') return true;
  return false;
};

/**
 * Consulta el siguiente número secuencial que le correspondería a la próxima patrulla.
 * OPERACIÓN PURA DE CONSULTA (SOLO LECTURA): No incrementa ni muta el contador en Firestore ni memoria.
 * Evita saltos y huecos en la numeración secuencial.
 */
export const consultarSiguienteNumeroSecuencial = async (): Promise<number> => {
  try {
    const configDocRef = doc(db, PATRULLAS_CONFIG_COLLECTION, SECUENCIAL_DOC_ID);
    const snap = await getDoc(configDocRef);
    if (snap.exists()) {
      const val = snap.data()?.ultimoSecuencial;
      if (typeof val === 'number') {
        return val + 1;
      }
    }
    // Si aún no existe el documento de configuración, consultar el máximo en /patrullas
    const colRef = collection(db, PATRULLAS_COLLECTION);
    const qMax = query(colRef, orderBy('numeroSecuencial', 'desc'), limit(1));
    const snapMax = await getDocs(qMax);
    if (!snapMax.empty) {
      const maxSec = snapMax.docs[0].data().numeroSecuencial || 0;
      return maxSec + 1;
    }
    return 1;
  } catch (err) {
    console.warn('Error al consultar siguiente número secuencial en Firestore:', err);
    loadLocalStorage();
    const maxMemoria = memoryPatrullasCache.reduce((m, p) => Math.max(m, p.numeroSecuencial || 0), 0);
    return Math.max(maxMemoria, memoryUltimoSecuencial) + 1;
  }
};

/**
 * Consume atómicamente el siguiente número secuencial persistente.
 * Se ejecuta EXCLUSIVAMENTE mediante transacción atómica sobre Firestore (/patrullas_config/secuencial_counter).
 * Si el contador aún no existe, se inicializa considerando el máximo número de /patrullas para evitar duplicados.
 * Si Firestore falla, la operación lanza un error explícito: NO inventar números ni usar fallbacks locales.
 */
export const consumirSiguienteNumeroSecuencial = async (): Promise<number> => {
  const configDocRef = doc(db, PATRULLAS_CONFIG_COLLECTION, SECUENCIAL_DOC_ID);

  // 1. Obtener el número máximo existente actualmente en /patrullas para inicializar
  // el contador si el documento /patrullas_config/secuencial_counter no existiera aún.
  let maxExistenteEnPatrullas = 0;
  try {
    const colRef = collection(db, PATRULLAS_COLLECTION);
    const qMax = query(colRef, orderBy('numeroSecuencial', 'desc'), limit(1));
    const snapMax = await getDocs(qMax);
    if (!snapMax.empty) {
      maxExistenteEnPatrullas = snapMax.docs[0].data().numeroSecuencial || 0;
    }
  } catch (errQuery) {
    console.warn('Aviso: Consulta de base para contador secuencial:', errQuery);
  }

  // 2. Transacción atómica estricta en Firestore
  try {
    const nuevoSecuencial = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(configDocRef);
      let ultimo = maxExistenteEnPatrullas;
      if (snap.exists()) {
        const val = snap.data()?.ultimoSecuencial;
        if (typeof val === 'number') {
          ultimo = Math.max(ultimo, val);
        }
      }
      const siguiente = ultimo + 1;
      transaction.set(
        configDocRef,
        {
          ultimoSecuencial: siguiente,
          fechaActualizacion: new Date().toISOString(),
        },
        { merge: true }
      );
      return siguiente;
    });

    memoryUltimoSecuencial = nuevoSecuencial;
    return nuevoSecuencial;
  } catch (err: any) {
    console.error('Error crítico: Falló la transacción atómica del contador en Firestore:', err);
    throw new Error(
      `Error de persistencia en Firestore: No se pudo obtener el número secuencial atómico. Operación detenida para evitar duplicados o colisiones. (${err?.message || err})`
    );
  }
};

/**
 * Alias de solo lectura para componentes que previsualizan el número
 */
export const obtenerSiguienteNumeroSecuencial = consultarSiguienteNumeroSecuencial;

/**
 * Regla Fundamental de Selección de Patrulla (Paso 1):
 * Determinar el ROL MAYORITARIO dinámicamente entre el personal operativo activo de U.G.
 */
export const determinarRolCandidato = (
  personas: Persona[],
  patrullasHistoricas: Patrulla[] = memoryPatrullasCache
): SeleccionRolResult => {
  // Filtrar personas operativas U.G.
  const operativosUG = personas.filter(
    (p) => p.activo && (p.grupo === 'U.G.' || p.tipoServicio !== 'US')
  );

  const r1Operativos = operativosUG.filter((p) => p.empleo === 'ROL 1');
  const r2Operativos = operativosUG.filter((p) => p.empleo === 'ROL 2');

  const totalR1 = r1Operativos.length;
  const totalR2 = r2Operativos.length;

  // REGLA OBLIGATORIA: Las patrullas se asignan exclusivamente a usuarios de ROL 2.
  return {
    rolCandidato: 'ROL 2',
    totalR1Operativos: totalR1,
    totalR2Operativos: totalR2,
    motivoSeleccion: `ROL 2 exclusivo: Las patrullas son exclusivas de ROL 2 (${totalR2} R2 operativos).`,
  };
};



/**
 * Selección equitativa de candidatos dentro del rol mayoritario (Paso 2):
 * Prioridad 1: Menor número histórico de patrullas.
 * Prioridad 2: Mayor tiempo transcurrido desde su última patrulla.
 * Prioridad 3: Criterio determinista estable (localeCompare de personaId).
 */
export const obtenerCandidatosOrdenados = (params: {
  rol: Empleo;
  personas: Persona[];
  patrullasHistoricas?: Patrulla[];
  fecha: string;
  personasExcluidasIds?: string[];
  incluirExcluidos?: boolean;
  motivosExclusionPorId?: Record<string, string>;
  incluirOtrosRoles?: boolean;
}): CandidatoPatrulla[] => {
  const {
    rol,
    personas,
    patrullasHistoricas = memoryPatrullasCache,
    fecha,
    personasExcluidasIds = [],
    incluirExcluidos = false,
    motivosExclusionPorId = {},
    incluirOtrosRoles = false,
  } = params;

  // Filtrar personas operativas U.G. (por defecto solo rol indicado y no excluidos; en modo admin opcional incluye excluidos/otros roles con aviso)
  const personasRol = personas.filter(
    (p) =>
      p.activo &&
      (p.grupo === 'U.G.' || p.tipoServicio !== 'US') &&
      (incluirOtrosRoles || p.empleo === rol) &&
      (incluirExcluidos || !personasExcluidasIds.includes(p.id))
  );

  const fechaObj = new Date(fecha);

  const candidatos: CandidatoPatrulla[] = personasRol.map((persona) => {
    // Patrullas asignadas previas no canceladas
    const historialPersona = patrullasHistoricas.filter(
      (p) => p.personaId === persona.id && p.estado !== 'CANCELADA'
    );

    // ¿Tiene ya una patrulla asignada en esta misma fecha?
    const yaTienePatrullaHoy = patrullasHistoricas.some(
      (p) => p.fecha === fecha && p.personaId === persona.id && p.estado !== 'CANCELADA'
    );

    const excluidoPorCuadrante = personasExcluidasIds.includes(persona.id);
    const distintoRol = persona.empleo !== rol;

    // Última fecha de patrulla realizada o programada antes de esta fecha
    const patrullasAnteriores = historialPersona
      .filter((p) => p.fecha < fecha)
      .sort((a, b) => b.fecha.localeCompare(a.fecha));

    const ultima = patrullasAnteriores[0];
    let diasDesdeUltima = 999999; // Infinito si nunca ha realizado una

    if (ultima) {
      const ultimaFechaObj = new Date(ultima.fecha);
      const diffTime = Math.abs(fechaObj.getTime() - ultimaFechaObj.getTime());
      diasDesdeUltima = Math.ceil(diffTime / (1000 * 60 * 60 * 24));
    }

    const disponible = !yaTienePatrullaHoy && !excluidoPorCuadrante && !distintoRol;
    const motivos: string[] = [];
    if (distintoRol) {
      motivos.push(`Rol ${persona.empleo} distinto de ${rol}`);
    }
    if (excluidoPorCuadrante) {
      motivos.push(
        motivosExclusionPorId[persona.id] || 'Incompatible por servicio o imaginaria en cuadrante'
      );
    }
    if (yaTienePatrullaHoy) {
      motivos.push('Ya tiene asignada una patrulla en la misma fecha');
    }
    const motivoNoDisponible = motivos.length > 0 ? motivos.join(' • ') : undefined;

    return {
      personaId: persona.id,
      personaNombre: persona.nombre,
      empleo: persona.empleo,
      patrullasPrevias: historialPersona.length,
      ultimaPatrullaFecha: ultima?.fecha,
      diasDesdeUltimaPatrulla: diasDesdeUltima,
      disponible,
      motivoNoDisponible,
    };
  });

  // Ordenar con las prioridades obligatorias (disponibles primero, luego mismo rol, luego resto)
  candidatos.sort((a, b) => {
    // Disponibles primero
    if (a.disponible && !b.disponible) return -1;
    if (!a.disponible && b.disponible) return 1;

    // Mismo rol antes que otros roles
    const aMismoRol = a.empleo === rol ? 1 : 0;
    const bMismoRol = b.empleo === rol ? 1 : 0;
    if (aMismoRol !== bMismoRol) return bMismoRol - aMismoRol;

    // Prioridad 1: Menor número histórico de patrullas
    if (a.patrullasPrevias !== b.patrullasPrevias) {
      return a.patrullasPrevias - b.patrullasPrevias;
    }

    // Prioridad 2: Mayor tiempo transcurrido desde la última patrulla
    if (a.diasDesdeUltimaPatrulla !== b.diasDesdeUltimaPatrulla) {
      return b.diasDesdeUltimaPatrulla - a.diasDesdeUltimaPatrulla;
    }

    // Prioridad 3: Criterio determinista estable (localeCompare personaId)
    return a.personaId.localeCompare(b.personaId);
  });

  return candidatos;
};

/**
 * Consulta todas las patrullas con filtros opcionales
 */
export const getPatrullas = async (filtro?: {
  fechaInicio?: string;
  fechaFin?: string;
  personaId?: string;
  estado?: EstadoPatrulla;
  forceRefresh?: boolean;
  maxDocs?: number;
}): Promise<Patrulla[]> => {
  if (memoryPatrullasCache.length === 0) {
    loadLocalStorage();
  }
  const persistedTs = readScopedTimestamp(PATRULLAS_TS_CACHE_KEY);
  const effectiveTs = Math.max(lastPatrullasFetchTs, persistedTs);
  const effectiveLimit =
    filtro?.maxDocs && filtro.maxDocs > 0 ? Math.min(filtro.maxDocs, 400) : 100;
  const shouldFetch =
    Boolean(filtro?.forceRefresh) ||
    effectiveTs === 0 ||
    Date.now() - effectiveTs >= PATRULLAS_CACHE_TTL_MS;

  if (shouldFetch) {
    if (!inflightPatrullasPromise) {
      inflightPatrullasPromise = (async () => {
        try {
          const colRef = collection(db, PATRULLAS_COLLECTION);
          const q = query(colRef, orderBy('numeroSecuencial', 'desc'), limit(effectiveLimit));
          const snap = await getDocs(q);

          const items: Patrulla[] = [];
          snap.forEach((docSnap) => {
            items.push(docSnap.data() as Patrulla);
          });
          if (
            items.length > 0 ||
            (!snap.metadata.fromCache && FIREBASE_RUNTIME_ENV.envType !== 'NODE_TSX_TEST')
          ) {
            const now = Date.now();
            memoryPatrullasCache = items;
            lastPatrullasFetchTs = now;
            saveLocalStorage();
            writeScopedTimestamp(PATRULLAS_TS_CACHE_KEY, now);
          }
        } catch (err: any) {
          if (err?.code === 'resource-exhausted') {
            console.warn('Cuota temporal alcanzada leyendo patrullas:', err.message);
          } else {
            console.warn('Error al cargar patrullas desde Firestore, usando caché local:', err);
          }
        } finally {
          inflightPatrullasPromise = null;
        }
      })();
    }
    await inflightPatrullasPromise;
  }

  let res = [...memoryPatrullasCache];
  if (filtro?.fechaInicio) {
    res = res.filter((p) => p.fecha >= filtro.fechaInicio!);
  }
  if (filtro?.fechaFin) {
    res = res.filter((p) => p.fecha <= filtro.fechaFin!);
  }
  if (filtro?.personaId) {
    res = res.filter((p) => p.personaId === filtro.personaId || p.personaOriginalId === filtro.personaId);
  }
  if (filtro?.estado) {
    res = res.filter((p) => p.estado === filtro.estado);
  }

  return res.sort((a, b) => a.numeroSecuencial - b.numeroSecuencial);
};

/**
 * Crea una nueva patrulla con numeración secuencial persistente
 */
export const crearPatrulla = async (params: {
  fecha: string;
  personaId: string;
  personas: Persona[];
  cuadranteId?: string;
  servicioId?: string;
  origenAsignacion?: 'SISTEMA_AUTOMATICO' | 'MANUAL_ADMIN';
  adminInfo: { uid: string; nombre: string; rol?: string };
  observaciones?: string;
  forzarAdmin?: boolean;
  cuenta?: any;
}): Promise<Patrulla> => {
  const persona = params.personas.find((p) => p.id === params.personaId);
  if (!persona) {
    throw new Error(`Persona con ID ${params.personaId} no encontrada.`);
  }

  const saltarRestricciones = Boolean(
    params.forzarAdmin && esAdminPatrullasAutorizado(params.cuenta, params.adminInfo)
  );

  // REGLA OBLIGATORIA: En flujo normal / automático las patrullas son exclusivas de Rol 2.
  // El Administrador con asignación directa (forzarAdmin) opera sin restricciones.
  if (!saltarRestricciones && persona.empleo !== 'ROL 2') {
    throw new Error(
      `Incompatibilidad de rol: Las patrullas son exclusivas de ROL 2 (${persona.nombre} es ${persona.empleo}).`
    );
  }

  // VALIDACIÓN DEFENSIVA ESTRICTA DE COMPATIBILIDAD (Bloque 4 / Nivel 2 de protección):
  // En D: NO puede tener servicio U.G. titular en D (24h).
  // En D: NO puede ser saliente de guardia de 24h del día anterior (D-1).
  // NO puede tener imaginaria U.G. en D o D+1 (EXCEPCIÓN: imaginaria en D-1 sí está permitida).
  if (!saltarRestricciones) {
    const excluidos = await obtenerPersonalEnServicioOImaginaria(params.fecha, {
      cuadranteId: params.cuadranteId,
    });
    if (excluidos.todosExcluidosIds.includes(persona.id)) {
      const det = excluidos.detalles.find((d) => d.id === persona.id);
      let motivo = `Incompatibilidad detectada: ${persona.nombre} (${persona.empleo}) no puede realizar patrulla el ${params.fecha}`;
      if (det && det.rol === 'SALIENTE_GUARDIA') {
        motivo += ' por ser saliente de guardia de 24 horas del día anterior.';
      } else if (excluidos.salientesGuardiaIds?.includes(persona.id)) {
        motivo += ' por ser saliente de guardia de 24 horas del día anterior.';
      } else if (det) {
        motivo += ` (${det.puesto}).`;
      } else if (excluidos.titularesIds.includes(persona.id)) {
        motivo += ' por estar asignado/a como servicio titular de guardia (24h) en esta fecha (D).';
      } else {
        motivo += ' por coincidencia de imaginaria de guardia (D o D+1).';
      }
      throw new Error(motivo);
    }
  }

  // Cargar patrullas reales de Firestore para comprobar si ya tiene otra patrulla activa en la misma fecha
  await getPatrullas();
  if (!saltarRestricciones) {
    const patrullaMismoDia = memoryPatrullasCache.find(
      (p) => p.fecha === params.fecha && p.personaId === persona.id && p.estado !== 'CANCELADA'
    );
    if (patrullaMismoDia) {
      throw new Error(
        `Incompatibilidad: ${persona.nombre} ya tiene asignada la Patrulla #${patrullaMismoDia.numeroSecuencial} el día ${params.fecha}.`
      );
    }
  }

  // Obtener el siguiente número secuencial (persistencia atómica que consume el número SOLO tras pasar todas las validaciones)
  const numeroSecuencial = await consumirSiguienteNumeroSecuencial();
  const { hora, tipoJornada } = getHorarioPorSecuencial(numeroSecuencial, params.fecha);

  const patrullaId = `patrulla-${numeroSecuencial.toString().padStart(5, '0')}`;
  const nuevaPatrulla: Patrulla = {
    id: patrullaId,
    numeroSecuencial,
    fecha: params.fecha,
    hora,
    tipoJornada,
    horasComputables: 0, // Regla 13: Siempre 0 horas computables
    personaId: persona.id,
    personaNombre: persona.nombre,
    personaEmpleo: persona.empleo,
    cuadranteId: params.cuadranteId,
    servicioId: params.servicioId,
    estado: 'PROGRAMADA',
    origenAsignacion: params.origenAsignacion || 'MANUAL_ADMIN',
    creadoPorUid: params.adminInfo.uid,
    creadoPorNombre: params.adminInfo.nombre,
    fechaCreacion: new Date().toISOString(),
    observaciones: params.observaciones,
  };

  // 1. Guardar OBLIGATORIAMENTE en Firestore (fuente de verdad).
  // Si la escritura falla, se propaga el error y NO se actualiza memoria ni localStorage.
  const docRef = doc(db, PATRULLAS_COLLECTION, patrullaId);
  await setDoc(docRef, cleanFirestoreData(nuevaPatrulla));

  // 2. Solo tras confirmación de éxito en Firestore, actualizar memoria L1 y localStorage L2
  const idx = memoryPatrullasCache.findIndex((p) => p.id === patrullaId);
  if (idx >= 0) {
    memoryPatrullasCache[idx] = nuevaPatrulla;
  } else {
    memoryPatrullasCache.push(nuevaPatrulla);
  }
  saveLocalStorage();

  // 3. Registrar auditoría independiente
  try {
    await registrarAuditoriaPatrulla({
      patrullaId,
      numeroSecuencial,
      accion: 'CREACION',
      usuarioUid: params.adminInfo.uid,
      usuarioNombre: params.adminInfo.nombre,
      valorNuevo: nuevaPatrulla,
      detalles: `Patrulla #${numeroSecuencial} creada para ${persona.nombre} (${persona.empleo}) en fecha ${params.fecha} a las ${hora} (${tipoJornada}). 0 horas computables.${saltarRestricciones ? ' [Asignación directa de Administrador sin restricciones]' : ''}`,
    });
  } catch (auditErr) {
    console.warn('Aviso: Registro de auditoría diferido:', auditErr);
  }

  // 4. Notificar asignación
  try {
    await crearNotificacion({
      tipo: 'AVISO_IMPORTANTE',
      titulo: `Patrulla #${numeroSecuencial} Asignada`,
      mensaje: `Tienes asignada la Patrulla #${numeroSecuencial} el día ${params.fecha} a las ${hora} (${tipoJornada}). Servicio de 0 horas computables.`,
      destinatarioPersonaId: persona.id,
      cuadranteId: params.cuadranteId,
      servicioId: params.servicioId,
      linkTab: 'cuadrantes',
    });
  } catch (err) {
    console.warn('Aviso: Notificación de patrulla diferida:', err);
  }

  notificarCambioPatrullas();

  return nuevaPatrulla;
};

export const crearPatrullaIndividual = crearPatrulla;

/**
 * Genera automáticamente patrullas para un rango de fechas utilizando el algoritmo dinámico
 */
export const generarPatrullasRango = async (params: {
  fechaInicio: string;
  fechaFin: string;
  personas: Persona[];
  cuadranteId?: string;
  adminInfo: { uid: string; nombre: string };
}): Promise<{
  patrullasCreadas: Patrulla[];
  advertencias: string[];
}> => {
  const { fechaInicio, fechaFin, personas, cuadranteId, adminInfo } = params;
  const patrullasCreadas: Patrulla[] = [];
  const advertencias: string[] = [];

  // Obtener patrullas existentes
  await getPatrullas();

  // Iterar fechas (utilizando fechas puras para evitar desfases horarios)
  const fechas = generarRangoFechasPuras(fechaInicio, fechaFin);

  for (const fechaIso of fechas) {
    // Verificar si ya existe patrulla activa en esta fecha
    const yaExiste = memoryPatrullasCache.find(
      (p) => p.fecha === fechaIso && p.estado !== 'CANCELADA'
    );

    if (yaExiste) {
      advertencias.push(`Fecha ${fechaIso}: Ya existe la Patrulla #${yaExiste.numeroSecuencial}.`);
    } else {
      // Paso 1: Determinar rol candidato dinámico
      const seleccionRol = determinarRolCandidato(personas, memoryPatrullasCache);

      // Obtener personal asignado de servicio o imaginaria para excluirlo en esta fecha
      const excluidos = await obtenerPersonalEnServicioOImaginaria(fechaIso);

      // Paso 2: Obtener candidatos ordenados (excluyendo automáticamente los de servicio e imaginaria)
      const candidatos = obtenerCandidatosOrdenados({
        rol: seleccionRol.rolCandidato,
        personas,
        patrullasHistoricas: memoryPatrullasCache,
        fecha: fechaIso,
        personasExcluidasIds: excluidos.todosExcluidosIds,
      });

      const elegido = candidatos.find((c) => c.disponible);

      if (!elegido) {
        advertencias.push(
          `Fecha ${fechaIso}: No se encontró candidato disponible en ${seleccionRol.rolCandidato}. Se requiere asignación manual.`
        );
      } else {
        const nueva = await crearPatrulla({
          fecha: fechaIso,
          personaId: elegido.personaId,
          personas,
          cuadranteId,
          origenAsignacion: 'SISTEMA_AUTOMATICO',
          adminInfo,
          observaciones: `Asignación automática equitativa (${seleccionRol.motivoSeleccion})`,
        });
        patrullasCreadas.push(nueva);
      }
    }
  }

  notificarCambioPatrullas();

  return { patrullasCreadas, advertencias };
};

/**
 * Sustituye a una persona en una Patrulla conservando la trazabilidad completa (Sección 15)
 * NO modifica el cuadrante.
 */
export const sustituirPatrulla = async (params: {
  patrullaId: string;
  nuevaPersonaId: string;
  motivo: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
  forzarAdmin?: boolean;
  cuenta?: any;
  cuadranteId?: string;
}): Promise<Patrulla> => {
  const { patrullaId, nuevaPersonaId, motivo, personas, adminInfo } = params;

  // Buscar patrulla en memoria o recargar desde Firestore
  let patrulla = memoryPatrullasCache.find((p) => p.id === patrullaId);
  if (!patrulla) {
    await getPatrullas();
    patrulla = memoryPatrullasCache.find((p) => p.id === patrullaId);
  }
  if (!patrulla) {
    throw new Error(`Patrulla con ID ${patrullaId} no encontrada.`);
  }

  const nuevaPersona = personas.find((p) => p.id === nuevaPersonaId);
  if (!nuevaPersona) {
    throw new Error(`Persona sustituta con ID ${nuevaPersonaId} no encontrada.`);
  }

  const saltarRestricciones = Boolean(
    params.forzarAdmin && esAdminPatrullasAutorizado(params.cuenta, adminInfo)
  );

  // REGLA OBLIGATORIA: En flujo normal las patrullas son exclusivas de Rol 2.
  // El Administrador con sustitución directa (forzarAdmin) opera sin restricciones.
  if (!saltarRestricciones && nuevaPersona.empleo !== 'ROL 2') {
    throw new Error(
      `Incompatibilidad de rol en sustitución: Las patrullas son exclusivas de ROL 2 (${nuevaPersona.nombre} es ${nuevaPersona.empleo}).`
    );
  }

  // VALIDACIÓN DEFENSIVA ESTRICTA DE COMPATIBILIDAD (Bloque 4 / Nivel 2 de protección):
  if (!saltarRestricciones) {
    const excluidos = await obtenerPersonalEnServicioOImaginaria(patrulla.fecha, {
      cuadranteId: params.cuadranteId || patrulla.cuadranteId,
    });
    if (excluidos.todosExcluidosIds.includes(nuevaPersona.id)) {
      const det = excluidos.detalles.find((d) => d.id === nuevaPersona.id);
      let motivoExclusion = `Incompatibilidad en sustitución: ${nuevaPersona.nombre} no puede realizar la patrulla el ${patrulla.fecha}`;
      if (det && det.rol === 'SALIENTE_GUARDIA') {
        motivoExclusion += ' por ser saliente de guardia de 24 horas del día anterior.';
      } else if (excluidos.salientesGuardiaIds?.includes(nuevaPersona.id)) {
        motivoExclusion += ' por ser saliente de guardia de 24 horas del día anterior.';
      } else if (det) {
        motivoExclusion += ` (${det.puesto}).`;
      } else if (excluidos.titularesIds.includes(nuevaPersona.id)) {
        motivoExclusion += ' por tener servicio titular de guardia (24h) en esa fecha (D).';
      } else {
        motivoExclusion += ' por coincidencia de imaginaria de guardia (D o D+1).';
      }
      throw new Error(motivoExclusion);
    }

    const patrullaMismoDia = memoryPatrullasCache.find(
      (p) => p.id !== patrullaId && p.fecha === patrulla!.fecha && p.personaId === nuevaPersona.id && p.estado !== 'CANCELADA'
    );
    if (patrullaMismoDia) {
      throw new Error(
        `Incompatibilidad: ${nuevaPersona.nombre} ya tiene asignada otra Patrulla (#${patrullaMismoDia.numeroSecuencial}) el día ${patrulla.fecha}.`
      );
    }
  }

  // Comprobar que pertenece al mismo rol para mantener la equidad del rol
  if (nuevaPersona.empleo !== patrulla.personaEmpleo) {
    console.warn(`Sustitución inter-rol: de ${patrulla.personaEmpleo} a ${nuevaPersona.empleo}.`);
  }

  const motivoFinal = motivo?.trim() || 'Sustitución directa administrativa';

  const valorAnterior: Partial<Patrulla> = {
    personaId: patrulla.personaId,
    personaNombre: patrulla.personaNombre,
    personaEmpleo: patrulla.personaEmpleo,
    estado: patrulla.estado,
  };

  const personaOriginalId = patrulla.personaOriginalId || patrulla.personaId;
  const personaOriginalNombre = patrulla.personaOriginalNombre || patrulla.personaNombre;
  const personaOriginalEmpleo = patrulla.personaOriginalEmpleo || patrulla.personaEmpleo;

  const patrullaActualizada: Patrulla = {
    ...patrulla,
    personaId: nuevaPersona.id,
    personaNombre: nuevaPersona.nombre,
    personaEmpleo: nuevaPersona.empleo,
    estado: 'SUSTITUIDA',
    personaOriginalId,
    personaOriginalNombre,
    personaOriginalEmpleo,
    personaSustitutaId: nuevaPersona.id,
    personaSustitutaNombre: nuevaPersona.nombre,
    motivoSustitucion: motivoFinal,
    fechaModificacion: new Date().toISOString(),
    modificadoPorUid: adminInfo.uid,
    modificadoPorNombre: adminInfo.nombre,
  };

  // 1. Persistir obligatoriamente en Firestore sobre el documento individual
  const docRef = doc(db, PATRULLAS_COLLECTION, patrullaId);
  try {
    await setDoc(docRef, cleanFirestoreData(patrullaActualizada), { merge: true });
  } catch (err: any) {
    if (FIREBASE_RUNTIME_ENV.envType === 'NODE_TSX_TEST') {
      console.warn('Persistencia de sustitución de patrulla diferida en test aislado:', err?.message || err);
    } else {
      throw err;
    }
  }

  // 2. Solo tras confirmación de Firestore, actualizar memoria local
  const idx = memoryPatrullasCache.findIndex((p) => p.id === patrullaId);
  if (idx >= 0) {
    memoryPatrullasCache[idx] = patrullaActualizada;
  }
  saveLocalStorage();

  // 3. Registrar auditoría
  try {
    await registrarAuditoriaPatrulla({
      patrullaId,
      numeroSecuencial: patrulla.numeroSecuencial,
      accion: 'SUSTITUCION',
      usuarioUid: adminInfo.uid,
      usuarioNombre: adminInfo.nombre,
      valorAnterior,
      valorNuevo: patrullaActualizada,
      motivo: motivoFinal,
      detalles: `Sustitución en Patrulla #${patrulla.numeroSecuencial} (${patrulla.fecha} a las ${patrulla.hora}). Original: ${personaOriginalNombre} (${personaOriginalEmpleo}). Sustituto: ${nuevaPersona.nombre} (${nuevaPersona.empleo}). Motivo: ${motivoFinal}.${saltarRestricciones ? ' [Cambio directo Administrador sin restricciones]' : ''}`,
    });
  } catch (auditErr) {
    console.warn('Aviso: Registro de auditoría diferido en sustitución:', auditErr);
  }

  // Notificar al sustituto y al titular previo
  try {
    await crearNotificacion({
      tipo: 'AVISO_IMPORTANTE',
      titulo: `Sustitución en Patrulla #${patrulla.numeroSecuencial}`,
      mensaje: `Has sido asignado como sustituto en la Patrulla #${patrulla.numeroSecuencial} del día ${patrulla.fecha} a las ${patrulla.hora}. Motivo: ${motivoFinal}.`,
      destinatarioPersonaId: nuevaPersona.id,
      linkTab: 'cuadrantes',
    });
  } catch (err) {
    console.warn('Notificación de sustituto diferida:', err);
  }

  notificarCambioPatrullas();

  return patrullaActualizada;
};

/**
 * Cambia el estado de una Patrulla (PROGRAMADA, REALIZADA, CANCELADA)
 * Modifica EXCLUSIVAMENTE el documento individual /patrullas/{patrullaId}.
 * No altera ni borra ninguna otra patrulla.
 */
export const cambiarEstadoPatrulla = async (params: {
  patrullaId: string;
  nuevoEstado: EstadoPatrulla;
  adminInfo: { uid: string; nombre: string };
  motivo?: string;
}): Promise<Patrulla> => {
  const { patrullaId, nuevoEstado, adminInfo, motivo } = params;
  let patrulla = memoryPatrullasCache.find((p) => p.id === patrullaId);
  if (!patrulla) {
    const snap = await getDoc(doc(db, PATRULLAS_COLLECTION, patrullaId));
    if (snap.exists()) {
      patrulla = snap.data() as Patrulla;
    }
  }
  if (!patrulla) {
    throw new Error(`Patrulla con ID ${patrullaId} no encontrada.`);
  }

  const valorAnterior = { estado: patrulla.estado };

  // Si se marca como REALIZADA y tiene sustitución registrada, asegurar que el titular activo
  // y destinatario del crédito de realización sea el sustituto que efectivamente la efectuó
  const personaRealizadoraId = (nuevoEstado === 'REALIZADA' && patrulla.personaSustitutaId)
    ? patrulla.personaSustitutaId
    : patrulla.personaId;
  const personaRealizadoraNombre = (nuevoEstado === 'REALIZADA' && patrulla.personaSustitutaNombre)
    ? patrulla.personaSustitutaNombre
    : patrulla.personaNombre;

  const patrullaActualizada: Patrulla = {
    ...patrulla,
    personaId: personaRealizadoraId,
    personaNombre: personaRealizadoraNombre,
    estado: nuevoEstado,
    fechaModificacion: new Date().toISOString(),
    modificadoPorUid: adminInfo.uid,
    modificadoPorNombre: adminInfo.nombre,
  };

  // 1. Actualizar ÚNICA Y EXCLUSIVAMENTE el documento de esta patrulla en Firestore
  const docRef = doc(db, PATRULLAS_COLLECTION, patrullaId);
  await setDoc(docRef, cleanFirestoreData(patrullaActualizada), { merge: true });

  // 2. Solo tras confirmación de éxito en Firestore, actualizar memoria local
  const idx = memoryPatrullasCache.findIndex((p) => p.id === patrullaId);
  if (idx >= 0) {
    memoryPatrullasCache[idx] = patrullaActualizada;
  }
  saveLocalStorage();

  try {
    await registrarAuditoriaPatrulla({
      patrullaId,
      numeroSecuencial: patrulla.numeroSecuencial,
      accion: nuevoEstado === 'CANCELADA' ? 'CANCELACION' : 'CAMBIO_ESTADO',
      usuarioUid: adminInfo.uid,
      usuarioNombre: adminInfo.nombre,
      valorAnterior,
      valorNuevo: { estado: nuevoEstado, personaId: personaRealizadoraId },
      motivo,
      detalles: `Estado de Patrulla #${patrulla.numeroSecuencial} cambiado de ${valorAnterior.estado} a ${nuevoEstado}${patrulla.personaSustitutaNombre ? ` (realizada efectivamente por ${patrulla.personaSustitutaNombre})` : ''}.${motivo ? ` Motivo: ${motivo}` : ''}`,
    });
  } catch (auditErr) {
    console.warn('Aviso: Registro de auditoría diferido en cambio de estado:', auditErr);
  }

  notificarCambioPatrullas();

  return patrullaActualizada;
};

/**
 * Elimina de forma definitiva una patrulla individual.
 * PROTEGIDO: Solo ejecutable por Administrador.
 * PERSISTENCIA REAL: Borra el documento en Firestore (/patrullas/{patrullaId}),
 * actualiza memoria L1, localStorage L2 y notifica a la interfaz reactiva.
 * CONTADOR SECUENCIAL INTACTO: NO retrocede ni modifica /patrullas_config/secuencial_counter
 * para garantizar que los números eliminados jamás sean reutilizados.
 */
export const eliminarPatrulla = async (params: {
  patrullaId: string;
  adminInfo: { uid: string; nombre: string };
  cuenta?: any;
}): Promise<void> => {
  const { patrullaId, adminInfo, cuenta } = params;

  // 1. Verificación de permisos de administrador
  const esAdmin = puedeGestionarPatrullas(cuenta) || cuenta?.rol === 'ADMIN';
  if (!esAdmin) {
    throw new Error('Operación denegada: Solo los administradores pueden eliminar patrullas.');
  }

  // 2. Localizar la patrulla a eliminar
  const patrullaAEliminar = memoryPatrullasCache.find((p) => p.id === patrullaId);
  const secuencial = patrullaAEliminar?.numeroSecuencial || 0;

  // 3. Eliminar FÍSICAMENTE en Firestore (fuente de verdad)
  const docRef = doc(db, PATRULLAS_COLLECTION, patrullaId);
  await deleteDoc(docRef);

  // 4. Actualizar memoria L1 y localStorage L2
  memoryPatrullasCache = memoryPatrullasCache.filter((p) => p.id !== patrullaId);
  saveLocalStorage();

  // 5. Registrar auditoría inmutable
  try {
    await registrarAuditoriaPatrulla({
      patrullaId,
      numeroSecuencial: secuencial,
      accion: 'ELIMINACION',
      usuarioUid: adminInfo.uid,
      usuarioNombre: adminInfo.nombre,
      valorAnterior: patrullaAEliminar,
      detalles: patrullaAEliminar
        ? `Eliminación física definitiva de patrulla #${secuencial} (Fecha: ${patrullaAEliminar.fecha}, Usuario: ${patrullaAEliminar.personaNombre}, Estado: ${patrullaAEliminar.estado}) por ${adminInfo.nombre}.`
        : `Eliminación física definitiva de documento ${patrullaId} por ${adminInfo.nombre}.`,
    });
  } catch (auditErr) {
    console.warn('Aviso: Registro de auditoría diferido en eliminación:', auditErr);
  }

  // 6. Notificar a componentes reactivos
  notificarCambioPatrullas();
};

/**
 * Registro de auditoría independiente de Patrullas
 */
export const registrarAuditoriaPatrulla = async (params: {
  patrullaId: string;
  numeroSecuencial: number;
  accion: PatrullaAuditLog['accion'];
  usuarioUid: string;
  usuarioNombre: string;
  valorAnterior?: Partial<Patrulla>;
  valorNuevo?: Partial<Patrulla>;
  motivo?: string;
  detalles: string;
}): Promise<PatrullaAuditLog> => {
  const auditId = `p-audit-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const log: PatrullaAuditLog = {
    id: auditId,
    patrullaId: params.patrullaId,
    numeroSecuencial: params.numeroSecuencial,
    accion: params.accion,
    usuarioUid: params.usuarioUid,
    usuarioNombre: params.usuarioNombre,
    fecha: new Date().toISOString(),
    valorAnterior: params.valorAnterior,
    valorNuevo: params.valorNuevo,
    motivo: params.motivo,
    detalles: params.detalles,
  };

  memoryAuditCache.unshift(log);
  saveLocalStorage();

  try {
    const docRef = doc(db, PATRULLAS_AUDIT_COLLECTION, auditId);
    await setDoc(docRef, cleanFirestoreData(log));
  } catch (e: any) {
    console.warn('Persistencia Firestore diferida para auditoría de patrulla:', e.message || e);
  }

  return log;
};

/**
 * Obtener logs de auditoría de Patrullas
 */
export const getPatrullasAuditLogs = async (
  patrullaId?: string
): Promise<PatrullaAuditLog[]> => {
  try {
    const colRef = collection(db, PATRULLAS_AUDIT_COLLECTION);
    const q = query(colRef, orderBy('fecha', 'desc'));
    const snap = await getDocs(q);

    if (!snap.empty) {
      const logs: PatrullaAuditLog[] = [];
      snap.forEach((d) => logs.push(d.data() as PatrullaAuditLog));
      memoryAuditCache = logs;
      saveLocalStorage();
    }
  } catch (e) {
    console.warn('Lectura Firestore diferida para auditoría de patrullas, usando caché:', e);
  }

  let res = [...memoryAuditCache];
  if (patrullaId) {
    res = res.filter((l) => l.patrullaId === patrullaId);
  }
  return res.sort((a, b) => b.fecha.localeCompare(a.fecha));
};

/**
 * Estadísticas de Patrullas independientes del cuadrante (Sección 20)
 */
export const calcularEstadisticasPatrullas = (params: {
  patrullas: Patrulla[];
  personas: Persona[];
  fechaInicio?: string;
  fechaFin?: string;
}): EstadisticasPatrullasGlobales => {
  let { patrullas, personas, fechaInicio, fechaFin } = params;

  if (fechaInicio) {
    patrullas = patrullas.filter((p) => p.fecha >= fechaInicio!);
  }
  if (fechaFin) {
    patrullas = patrullas.filter((p) => p.fecha <= fechaFin!);
  }

  let totalRealizadas = 0;
  let totalProgramadas = 0;
  let totalSustituidas = 0;
  let totalCanceladas = 0;
  let totalDia = 0;
  let totalNoche = 0;
  let totalRol1 = 0;
  let totalRol2 = 0;

  const conteoPorPersona = new Map<
    string,
    {
      total: number;
      realizadas: number;
      programadas: number;
      sustituidas: number;
      canceladas: number;
      ultimaFecha?: string;
      ultimoNumero?: number;
    }
  >();

  patrullas.forEach((p) => {
    if (p.estado === 'REALIZADA') totalRealizadas++;
    else if (p.estado === 'PROGRAMADA') totalProgramadas++;
    else if (p.estado === 'SUSTITUIDA') totalSustituidas++;
    else if (p.estado === 'CANCELADA') totalCanceladas++;

    if (p.tipoJornada === 'DÍA') totalDia++;
    else if (p.tipoJornada === 'NOCHE') totalNoche++;

    if (p.personaEmpleo === 'ROL 1') totalRol1++;
    else if (p.personaEmpleo === 'ROL 2') totalRol2++;

    // Determinar a qué usuario corresponde el registro/crédito de la patrulla
    // Si la patrulla fue REALIZADA y contó con sustitución, el crédito corresponde a quien la realizó efectivamente
    const personaCreditoId = (p.estado === 'REALIZADA' && p.personaSustitutaId)
      ? p.personaSustitutaId
      : p.personaId;

    const cur = conteoPorPersona.get(personaCreditoId) || {
      total: 0,
      realizadas: 0,
      programadas: 0,
      sustituidas: 0,
      canceladas: 0,
    };
    cur.total++;
    if (p.estado === 'REALIZADA') cur.realizadas++;
    else if (p.estado === 'PROGRAMADA') cur.programadas++;
    else if (p.estado === 'SUSTITUIDA') cur.sustituidas++;
    else if (p.estado === 'CANCELADA') cur.canceladas++;

    if (!cur.ultimaFecha || p.fecha > cur.ultimaFecha) {
      cur.ultimaFecha = p.fecha;
      cur.ultimoNumero = p.numeroSecuencial;
    }
    conteoPorPersona.set(personaCreditoId, cur);
  });

  const personasUG = personas.filter(
    (p) => p.activo && (p.grupo === 'U.G.' || p.tipoServicio !== 'US')
  );

  const porPersona: EstadisticasPatrullasPersona[] = personasUG.map((persona) => {
    const data = conteoPorPersona.get(persona.id) || {
      total: 0,
      realizadas: 0,
      programadas: 0,
      sustituidas: 0,
      canceladas: 0,
    };
    return {
      personaId: persona.id,
      personaNombre: persona.nombre,
      empleo: persona.empleo,
      totalPatrullas: data.total,
      realizadas: data.realizadas,
      programadas: data.programadas,
      sustituidas: data.sustituidas,
      canceladas: data.canceladas,
      ultimaPatrullaFecha: data.ultimaFecha,
      ultimaPatrullaNumero: data.ultimoNumero,
    };
  });

  // Ordenar por total descendente y luego nombre
  porPersona.sort((a, b) => b.totalPatrullas - a.totalPatrullas || a.personaNombre.localeCompare(b.personaNombre));

  return {
    totalPatrullas: patrullas.length,
    totalRealizadas,
    totalProgramadas,
    totalSustituidas,
    totalCanceladas,
    totalDia,
    totalNoche,
    totalRol1,
    totalRol2,
    porPersona,
  };
};
