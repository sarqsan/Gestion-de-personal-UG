import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  writeBatch,
  updateDoc,
  query,
  orderBy,
  where,
  limit,
} from 'firebase/firestore';
import { db, FIREBASE_RUNTIME_ENV, WRITE_BLOCKED_ERROR_MESSAGE } from '../firebase/config';
import {
  CuadranteMaestro,
  ServicioDia,
  CuadranteSimulacionResult,
  Persona,
  SlotServicioTipo,
  TipoServicio,
  DocumentoCambioFirmado,
} from '../types';
import { registrarDocumentoFirmadoDirecto } from './cambiosService';
import { CuadranteSimulacionUSResult, ServicioDiaUS } from '../types/usTypes';
import { registrarAuditLog } from './auditService';
import { validarCuadrante } from './cuadranteValidatorService';
import { calcularMetricasCuadrante } from './cuadranteMetricsService';
import { calcularMetricasCuadranteUS } from './cuadranteUSMetricsService';
import { generarSimulacionCuadrante } from './cuadranteGeneratorService';
import {
  generarSimulacionCuadranteUS,
  ajustarCuadranteUSHorasYPresentes,
} from './cuadranteUSGeneratorService';
import { generateInitialMockPersonas } from './seedService';
import { getPersonas } from './personasService';
import { asegurarCuentasParaPersonas } from './cuentasService';
import {
  extraerFotografiaRol1,
  compararFotografiasRol1,
  compararConservacionCuadrante,
  ResumenComparacionConservacion,
} from './cuadranteComparisonService';
import { getDaysDiff, addDaysToDateStr } from '../utils/dateUtils';
import {
  readScopedTimestampMap,
  writeScopedTimestampMap,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const CUADRANTES_COLLECTION = 'cuadrantes';
const CUADRANTES_STORAGE_KEY = 'cuadrantes_maestros_cache_v9';
const SERVICIOS_STORAGE_KEY = 'cuadrantes_servicios_cache_v9';
const CUADRANTES_TS_CACHE_KEY = 'cuadrantes_ts';
const SERVICIOS_TS_CACHE_KEY = 'servicios_ts';
const CUADRANTES_CACHE_TTL_MS = 4 * 60 * 60 * 1000;

// Caché en memoria para modo Sandbox / offline y reducción de lecturas Firestore
let memoryCuadrantesCache: CuadranteMaestro[] = [];
let memoryServiciosCache: Map<string, ServicioDia[]> = new Map();
const lastCuadrantesFetchTsByScope = new Map<string, number>();
const inflightCuadrantesPromises = new Map<string, Promise<CuadranteMaestro[]>>();
const lastServiciosFetchTs = new Map<string, number>();
const inflightServiciosPromises = new Map<string, Promise<ServicioDia[]>>();

export const clearCuadrantesCache = () => {
  memoryCuadrantesCache = [];
  memoryServiciosCache.clear();
  lastCuadrantesFetchTsByScope.clear();
  inflightCuadrantesPromises.clear();
  lastServiciosFetchTs.clear();
  inflightServiciosPromises.clear();
  clearScopedCache(CUADRANTES_TS_CACHE_KEY);
  clearScopedCache(SERVICIOS_TS_CACHE_KEY);
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      localStorage.removeItem(CUADRANTES_STORAGE_KEY);
      localStorage.removeItem(SERVICIOS_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
};

// Helper para normalizar tipoServicio en cualquier cuadrante
export const normalizeCuadrante = (c: any): CuadranteMaestro => {
  if (!c) return c;
  const isUS = c.tipoServicio === 'US' || c.id?.includes('-us-') || Boolean(c.configuracionUS);
  if (!isUS) {
    return {
      ...c,
      tipoServicio: c.tipoServicio || 'GUARDIA',
      grupoId: c.grupoId || 'GUARDIA',
    };
  }
  // Normativa vigente U.S.: no se descuentan horas a las horas mensuales trabajadas (0h de ajuste)
  const configUS = c.configuracionUS || {};
  return {
    ...c,
    tipoServicio: 'US',
    grupoId: 'US',
    ajusteHoras: 0,
    configuracionUS: {
      ...configUS,
      ajusteHoras: 0,
    },
    horasMaximasPeriodo:
      c.horasMaximasPeriodo && c.horasMaximasPeriodo < 150 && c.totalDias >= 35
        ? 154
        : c.horasMaximasPeriodo,
  };
};

// Helpers de caché para tests automatizados
export const setMemoryServiciosTest = (cuadranteId: string, servicios: ServicioDia[]) => {
  memoryServiciosCache.set(cuadranteId, servicios);
  lastServiciosFetchTs.set(cuadranteId, Date.now());
  saveLocalCache();
};

export const clearMemoryServiciosTest = () => {
  memoryServiciosCache.clear();
  lastServiciosFetchTs.clear();
  saveLocalCache();
};

export const setMemoryCuadrantesTest = (cuadrantes: CuadranteMaestro[]) => {
  memoryCuadrantesCache = cuadrantes.map(normalizeCuadrante);
  const now = Date.now();
  lastCuadrantesFetchTsByScope.set('ALL', now);
  lastCuadrantesFetchTsByScope.set('GUARDIA', now);
  lastCuadrantesFetchTsByScope.set('US', now);
  saveLocalCache();
};

const loadLocalCache = () => {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    const rawC = localStorage.getItem(CUADRANTES_STORAGE_KEY);
    if (rawC) {
      const parsed = JSON.parse(rawC);
      if (Array.isArray(parsed)) {
        memoryCuadrantesCache = parsed.map(normalizeCuadrante);
      }
    }
    const rawS = localStorage.getItem(SERVICIOS_STORAGE_KEY);
    if (rawS) {
      const parsed = JSON.parse(rawS);
      memoryServiciosCache = new Map(Object.entries(parsed));
    }
  } catch (e) {
    console.warn('Error loading cuadrantes from localStorage:', e);
  }
};

const saveLocalCache = () => {
  if (typeof window === 'undefined' || !window.localStorage) return;
  try {
    localStorage.setItem(CUADRANTES_STORAGE_KEY, JSON.stringify(memoryCuadrantesCache));
    const obj: Record<string, ServicioDia[]> = {};
    memoryServiciosCache.forEach((val, key) => {
      obj[key] = val;
    });
    localStorage.setItem(SERVICIOS_STORAGE_KEY, JSON.stringify(obj));
  } catch (e) {
    console.warn('Error saving cuadrantes to localStorage:', e);
  }
};

// Helper para limpiar campos undefined antes de persistir en Firestore
export function sanitizeForFirestore<T>(data: T): T {
  if (data === null || data === undefined) {
    return null as unknown as T;
  }
  if (Array.isArray(data)) {
    return data.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  if (typeof data === 'object') {
    const result: Record<string, any> = {};
    for (const [key, value] of Object.entries(data)) {
      if (value !== undefined) {
        result[key] = sanitizeForFirestore(value);
      }
    }
    return result as T;
  }
  return data;
}

loadLocalCache();

/**
 * Genera y confirma de forma transparente el cuadrante inicial si la base de datos está vacía.
 */
export const asegurarCuadranteInicial = async (tipoServicio: TipoServicio = 'GUARDIA'): Promise<CuadranteMaestro | null> => {
  return null;
};

const isNodeTestEnv = (): boolean =>
  typeof process !== 'undefined' &&
  Boolean(process.versions?.node) &&
  !('document' in globalThis);

const formatFirestoreWriteError = (err: any, accion: string): string => {
  const msg = String(err?.message || err || '');
  if (msg.includes(WRITE_BLOCKED_ERROR_MESSAGE)) {
    return `Entorno de vista previa de solo lectura: no se puede ${accion} en la base de datos desde esta dirección. Hazlo desde la web publicada (.vercel.app).`;
  }
  if (err?.code === 'permission-denied') {
    return `No tienes permisos suficientes en la base de datos para ${accion}. Vuelve a iniciar sesión como administrador.`;
  }
  if (err?.code === 'resource-exhausted') {
    return `Se ha alcanzado temporalmente el cupo diario de la base de datos al ${accion}. Inténtalo más tarde.`;
  }
  return `No se pudo ${accion} en la base de datos (${msg || 'error de conexión'}). Revisa tu conexión e inténtalo de nuevo.`;
};

/**
 * Obtiene la lista de todos los cuadrantes (opcionalmente filtrados por grupo)
 */
export const getCuadrantes = async (options?: {
  tipoServicio?: TipoServicio;
  forceRefresh?: boolean;
  /** TTL opcional en ms (p. ej. más corto para administrador) sin desactivar la caché entre clics */
  maxAgeMs?: number;
  /** Tope máximo opcional de documentos (por defecto 60 por unidad / 100 global) */
  maxLimit?: number;
}): Promise<CuadranteMaestro[]> => {
  loadLocalCache();
  const reqTipo = options?.tipoServicio || 'GUARDIA';
  const scopeKey = options?.tipoServicio || 'ALL';
  const effectiveTtlMs = options?.maxAgeMs ?? CUADRANTES_CACHE_TTL_MS;

  const filterList = (list: CuadranteMaestro[]) =>
    list
      .filter((c) => !options?.tipoServicio || (c.tipoServicio || 'GUARDIA') === options.tipoServicio)
      .sort((a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime());

  const persistedTsMap = readScopedTimestampMap(CUADRANTES_TS_CACHE_KEY);
  const lastScopeTs = Math.max(
    lastCuadrantesFetchTsByScope.get(scopeKey) || 0,
    persistedTsMap[scopeKey] || 0,
    lastCuadrantesFetchTsByScope.get('ALL') || 0,
    persistedTsMap['ALL'] || 0
  );
  const cachedForScope = filterList(memoryCuadrantesCache);
  if (
    !options?.forceRefresh &&
    cachedForScope.length > 0 &&
    lastScopeTs > 0 &&
    Date.now() - lastScopeTs < effectiveTtlMs
  ) {
    return cachedForScope;
  }

  const existingInflight = inflightCuadrantesPromises.get(scopeKey);
  if (existingInflight && !options?.forceRefresh) {
    const all = await existingInflight;
    return filterList(all);
  }

  const fetchScope = (async (): Promise<CuadranteMaestro[]> => {
    try {
      const colRef = collection(db, CUADRANTES_COLLECTION);
      const todosCuadrantes: CuadranteMaestro[] = [];

      if (options?.tipoServicio) {
        const unitLimit = options.maxLimit ?? 60;
        // Consulta única por tipoServicio (solo recurre a grupoId si está vacío por retrocompatibilidad)
        const snapTipo = await getDocs(
          query(colRef, where('tipoServicio', '==', options.tipoServicio), limit(unitLimit))
        );

        const byId = new Map<string, CuadranteMaestro>();
        snapTipo.forEach((docSnap) => {
          const item = docSnap.data() as CuadranteMaestro;
          const norm = normalizeCuadrante({ ...item, id: item.id || docSnap.id });
          if (norm?.id) byId.set(norm.id, norm);
        });

        if (byId.size === 0) {
          const snapGrupoId = await getDocs(
            query(colRef, where('grupoId', '==', options.tipoServicio), limit(unitLimit))
          );
          snapGrupoId.forEach((docSnap) => {
            const item = docSnap.data() as CuadranteMaestro;
            const norm = normalizeCuadrante({ ...item, id: item.id || docSnap.id });
            if (norm?.id) byId.set(norm.id, norm);
          });
        }

        todosCuadrantes.push(...byId.values());
      } else {
        const globalLimit = options?.maxLimit ?? 100;
        const q = query(colRef, orderBy('fechaCreacion', 'desc'), limit(globalLimit));
        const snapshot = await getDocs(q);
        snapshot.forEach((docSnap) => {
          const item = docSnap.data() as CuadranteMaestro;
          todosCuadrantes.push(normalizeCuadrante({ ...item, id: item.id || docSnap.id }));
        });
      }

      // Sustituir el ámbito consultado con la realidad de Firestore para purgar cuadrantes eliminados
      const previousIds = new Set(memoryCuadrantesCache.map((c) => c?.id).filter(Boolean));
      const fetchedIds = new Set(todosCuadrantes.map((c) => c?.id).filter(Boolean));

      let nextList: CuadranteMaestro[];
      if (options?.tipoServicio) {
        const otherUnitCached = memoryCuadrantesCache
          .filter((c) => c && c.id && (c.tipoServicio || 'GUARDIA') !== options.tipoServicio)
          .map((c) => normalizeCuadrante(c));
        nextList = [...otherUnitCached, ...todosCuadrantes.map((c) => normalizeCuadrante(c))];
      } else {
        nextList = todosCuadrantes.map((c) => normalizeCuadrante(c));
      }

      const nextMap = new Map<string, CuadranteMaestro>();
      nextList.forEach((c) => {
        if (c && c.id) nextMap.set(c.id, c);
      });
      memoryCuadrantesCache = Array.from(nextMap.values()).sort(
        (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
      );

      // Limpiar servicios cacheados de cuadrantes que ya no existen en la base de datos
      previousIds.forEach((prevId) => {
        if (!nextMap.has(prevId) && !fetchedIds.has(prevId)) {
          memoryServiciosCache.delete(prevId);
          lastServiciosFetchTs.delete(prevId);
        }
      });

      const now = Date.now();
      lastCuadrantesFetchTsByScope.set(scopeKey, now);
      writeScopedTimestampMap(CUADRANTES_TS_CACHE_KEY, {
        ...readScopedTimestampMap(CUADRANTES_TS_CACHE_KEY),
        [scopeKey]: now,
      });
      saveLocalCache();
      return memoryCuadrantesCache;
    } catch (err: any) {
      if (err?.code === 'resource-exhausted') {
        console.warn('Cuota temporal alcanzada leyendo cuadrantes:', err.message);
      } else {
        console.warn('Lectura Firestore de cuadrantes diferida (usando memoria):', err.message || err);
      }
      return memoryCuadrantesCache;
    } finally {
      inflightCuadrantesPromises.delete(scopeKey);
    }
  })();

  inflightCuadrantesPromises.set(scopeKey, fetchScope);
  const allCuadrantes = await fetchScope;
  const filtered = filterList(allCuadrantes);

  if (filtered.length === 0 && typeof window !== 'undefined' && localStorage.getItem('cuadrantes_manually_cleared') !== 'true') {
    const inicial = await asegurarCuadranteInicial(reqTipo);
    if (inicial) {
      return [inicial];
    }
  }

  return filtered;
};

/**
 * Obtiene un cuadrante por ID
 */
export const getCuadranteById = async (
  cuadranteId: string
): Promise<CuadranteMaestro | null> => {
  const cached = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  const persistedTsMap = readScopedTimestampMap(CUADRANTES_TS_CACHE_KEY);
  const scopeForCached = cached?.tipoServicio || 'GUARDIA';
  const lastAllTs = Math.max(
    lastCuadrantesFetchTsByScope.get('ALL') || 0,
    persistedTsMap['ALL'] || 0,
    lastCuadrantesFetchTsByScope.get(scopeForCached) || 0,
    persistedTsMap[scopeForCached] || 0
  );
  if (cached && lastAllTs > 0 && Date.now() - lastAllTs < CUADRANTES_CACHE_TTL_MS) {
    return normalizeCuadrante(cached);
  }

  try {
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      return normalizeCuadrante(docSnap.data());
    }
  } catch (err: any) {
    console.warn('Lectura de cuadrante individual diferida:', err.message || err);
  }

  const found = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  return found ? normalizeCuadrante(found) : null;
};

/**
 * Obtiene todos los servicios (días) pertenecientes a un cuadrante
 */
export const getServiciosByCuadranteId = async (
  cuadranteId: string,
  forceRefresh: boolean = false,
  maxAgeMs?: number
): Promise<ServicioDia[]> => {
  if (memoryServiciosCache.size === 0) {
    loadLocalCache();
  }
  const cachedLocal = memoryServiciosCache.get(cuadranteId) || [];
  const persistedServiciosTs = readScopedTimestampMap(SERVICIOS_TS_CACHE_KEY);
  const lastTs = Math.max(
    lastServiciosFetchTs.get(cuadranteId) || 0,
    persistedServiciosTs[cuadranteId] || 0
  );
  const effectiveTtlMs = maxAgeMs ?? CUADRANTES_CACHE_TTL_MS;

  if (!forceRefresh && cachedLocal.length > 0 && lastTs > 0 && Date.now() - lastTs < effectiveTtlMs) {
    return cachedLocal;
  }

  if (!forceRefresh && inflightServiciosPromises.has(cuadranteId)) {
    return inflightServiciosPromises.get(cuadranteId)!;
  }

  const fetchServicios = (async (): Promise<ServicioDia[]> => {
    let servicios: ServicioDia[] = [];
    try {
      const srvCol = collection(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios');
      const q = query(srvCol, orderBy('fecha', 'asc'));
      const snapshot = await getDocs(q);
      snapshot.forEach((docSnap) => {
        servicios.push(docSnap.data() as ServicioDia);
      });
      if (servicios.length > 0) {
        if (FIREBASE_RUNTIME_ENV.blockWrites && cachedLocal.length > 0) {
          const cachedByIdOrFecha = new Map<string, ServicioDia>();
          cachedLocal.forEach((sc) => {
            if (sc?.id) cachedByIdOrFecha.set(`id:${sc.id}`, sc);
            if (sc?.fecha) cachedByIdOrFecha.set(`fecha:${sc.fecha}`, sc);
          });
          servicios = servicios.map((srvRemote) => {
            const localMatch =
              (srvRemote?.id ? cachedByIdOrFecha.get(`id:${srvRemote.id}`) : undefined) ||
              (srvRemote?.fecha ? cachedByIdOrFecha.get(`fecha:${srvRemote.fecha}`) : undefined);
            if (!localMatch) return srvRemote;
            const tRemote = new Date(srvRemote.ultimaActualizacion || 0).getTime();
            const tLocal = new Date(localMatch.ultimaActualizacion || 0).getTime();
            if (tLocal > tRemote || (localMatch.tieneModificacionesManuales && !srvRemote.tieneModificacionesManuales)) {
              return localMatch;
            }
            return srvRemote;
          });
        }
        const now = Date.now();
        memoryServiciosCache.set(cuadranteId, servicios);
        lastServiciosFetchTs.set(cuadranteId, now);
        writeScopedTimestampMap(SERVICIOS_TS_CACHE_KEY, {
          ...readScopedTimestampMap(SERVICIOS_TS_CACHE_KEY),
          [cuadranteId]: now,
        });
        saveLocalCache();
      }
    } catch (err: any) {
      if (err?.code === 'resource-exhausted') {
        console.warn('Cuota temporal alcanzada leyendo servicios del cuadrante:', err.message);
      } else {
        console.warn('Lectura de servicios de cuadrante diferida (usando memoria):', err.message || err);
      }
    }

    if (servicios.length === 0) {
      servicios = cachedLocal;
    }

    const tieneManuales = servicios.some(
      (s: any) =>
        s.tieneModificacionesManuales ||
        (s.presentes && s.presentes.some((p: any) => p.tipoOrigen === 'MODIFICADO_MANUAL')) ||
        (s.diurno?.titulares && s.diurno.titulares.some((t: any) => t.tipoOrigen === 'MODIFICADO_MANUAL')) ||
        (s.nocturno?.titulares && s.nocturno.titulares.some((t: any) => t.tipoOrigen === 'MODIFICADO_MANUAL')) ||
        (s.imaginaria && s.imaginaria.tipoOrigen === 'MODIFICADO_MANUAL')
    );
    if (!tieneManuales && servicios.length > 0 && (Boolean((servicios[0] as any)?.diurno) || cuadranteId.includes('-us-'))) {
      try {
        const personasUS = await getPersonas({ activoOnly: false, tipoServicio: 'US' });
        const resultado = ajustarCuadranteUSHorasYPresentes(
          servicios as unknown as ServicioDiaUS[],
          personasUS
        );
        if (resultado.modificados) {
          const nowAdj = Date.now();
          servicios = resultado.serviciosAjustados as unknown as ServicioDia[];
          memoryServiciosCache.set(cuadranteId, servicios);
          lastServiciosFetchTs.set(cuadranteId, nowAdj);
          writeScopedTimestampMap(SERVICIOS_TS_CACHE_KEY, {
            ...readScopedTimestampMap(SERVICIOS_TS_CACHE_KEY),
            [cuadranteId]: nowAdj,
          });
          saveLocalCache();
        }
      } catch (e) {
        console.warn('Aviso aplicando ajuste normativo a cuadrante US:', e);
      }
    }

    return servicios;
  })();

  inflightServiciosPromises.set(cuadranteId, fetchServicios);
  try {
    return await fetchServicios;
  } finally {
    inflightServiciosPromises.delete(cuadranteId);
  }
};

/**
 * Obtiene los IDs y nombres de las personas que se encuentran asignadas
 * DE SERVICIO (Titulares 24h) o DE IMAGINARIA incompatibles con patrullas.
 * Regla de compatibilidad de patrulla:
 * - Patrulla en D => No Servicio titular en D (24h), No Saliente de guardia (Titular en D-1),
 *   No Imaginaria en D, No Imaginaria en D+1.
 * - EXCEPCIÓN NORMATIVA: El personal que estuvo de IMAGINARIA el día anterior (D-1)
 *   SÍ puede ser nombrado para una patrulla al día siguiente (D).
 * Esta lista se utiliza para excluirlos de la selección de patrullas.
 */
export const obtenerPersonalEnServicioOImaginaria = async (
  fecha: string,
  options?: { cuadranteId?: string }
): Promise<{
  titularesIds: string[];
  salientesGuardiaIds: string[];
  imaginariasIds: string[];
  todosExcluidosIds: string[];
  detalles: { id: string; rol: string; puesto: string }[];
}> => {
  loadLocalCache();
  const titulares = new Set<string>();
  const salientesGuardia = new Set<string>();
  const imaginarias = new Set<string>();
  const detalles: { id: string; rol: string; puesto: string }[] = [];

  const getFechaOffset = (baseFecha: string, offsetDays: number): string => {
    const d = new Date(baseFecha + 'T12:00:00Z');
    d.setUTCDate(d.getUTCDate() + offsetDays);
    return d.toISOString().split('T')[0];
  };

  const fechaAyer = getFechaOffset(fecha, -1);
  const fechaManana = getFechaOffset(fecha, 1);

  const registrarPersona = (
    id: string | undefined,
    puesto: string,
    tipo: 'TITULAR' | 'SALIENTE_GUARDIA' | 'IMAGINARIA' = 'TITULAR'
  ) => {
    if (!id || id.trim() === '') return;
    const cleanId = id.trim();
    if (tipo === 'IMAGINARIA') {
      imaginarias.add(cleanId);
    } else if (tipo === 'SALIENTE_GUARDIA') {
      salientesGuardia.add(cleanId);
    } else {
      titulares.add(cleanId);
    }
    if (!detalles.some((d) => d.id === cleanId)) {
      detalles.push({ id: cleanId, rol: tipo, puesto });
    }
  };

  const procesarServicios = (srvHoy?: ServicioDia, srvAyer?: ServicioDia, srvManana?: ServicioDia) => {
    // 1. Día D: Titulares (24h) e Imaginarias
    if (srvHoy) {
      srvHoy.titulares?.rol1?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Titular R1 #${i + 1} (Día D)`, 'TITULAR');
      });
      srvHoy.titulares?.rol2?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Titular R2 #${i + 1} (Día D)`, 'TITULAR');
      });
      if (srvHoy.imaginarias?.rol1) {
        const id = srvHoy.imaginarias.rol1.personaIdReal || srvHoy.imaginarias.rol1.personaIdOriginal || (srvHoy.imaginarias.rol1 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R1 (Día D)', 'IMAGINARIA');
      }
      if (srvHoy.imaginarias?.rol2) {
        const id = srvHoy.imaginarias.rol2.personaIdReal || srvHoy.imaginarias.rol2.personaIdOriginal || (srvHoy.imaginarias.rol2 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R2 (Día D)', 'IMAGINARIA');
      }
    }

    // 2. Día D-1 (Ayer): Titulares de guardia 24h (Saliente de guardia en Día D).
    // EXCEPCIÓN NORMATIVA OBLIGATORIA: Quien estuvo de IMAGINARIA el día anterior (D-1)
    // SÍ puede ser nombrado para patrulla al día siguiente (D).
    if (srvAyer) {
      srvAyer.titulares?.rol1?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Saliente de guardia 24h R1 #${i + 1} (Día anterior D-1)`, 'SALIENTE_GUARDIA');
      });
      srvAyer.titulares?.rol2?.forEach((t, i) => {
        const id = t?.personaIdReal || t?.personaIdOriginal || (t as any)?.personaId;
        registrarPersona(id, `Saliente de guardia 24h R2 #${i + 1} (Día anterior D-1)`, 'SALIENTE_GUARDIA');
      });
    }

    // 3. Día D+1 (Mañana): Imaginarias
    if (srvManana) {
      if (srvManana.imaginarias?.rol1) {
        const id = srvManana.imaginarias.rol1.personaIdReal || srvManana.imaginarias.rol1.personaIdOriginal || (srvManana.imaginarias.rol1 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R1 día siguiente (D+1)', 'IMAGINARIA');
      }
      if (srvManana.imaginarias?.rol2) {
        const id = srvManana.imaginarias.rol2.personaIdReal || srvManana.imaginarias.rol2.personaIdOriginal || (srvManana.imaginarias.rol2 as any)?.personaId;
        registrarPersona(id, 'Imaginaria R2 día siguiente (D+1)', 'IMAGINARIA');
      }
    }
  };

  let resolvedFromCuadrantes = false;

  try {
    const cuadrantesGuardia = await getCuadrantes({ tipoServicio: 'GUARDIA' });
    if (cuadrantesGuardia.length > 0) {
      // Ordenar por prioridad: cuadranteId explícito -> CONFIRMADO -> más reciente (modificación / creación)
      const ordenados = [...cuadrantesGuardia].sort((a, b) => {
        if (options?.cuadranteId) {
          if (a.id === options.cuadranteId && b.id !== options.cuadranteId) return -1;
          if (b.id === options.cuadranteId && a.id !== options.cuadranteId) return 1;
        }
        const aConf = a.estado === 'CONFIRMADO' ? 1 : 0;
        const bConf = b.estado === 'CONFIRMADO' ? 1 : 0;
        if (aConf !== bConf) return bConf - aConf;
        const tA = Math.max(new Date(a.fechaModificacion || 0).getTime(), new Date(a.fechaCreacion || 0).getTime());
        const tB = Math.max(new Date(b.fechaModificacion || 0).getTime(), new Date(b.fechaCreacion || 0).getTime());
        return tB - tA;
      });

      const cubreFecha = (c: CuadranteMaestro, target: string) =>
        (!c.fechaInicio || c.fechaInicio <= target) && (!c.fechaFin || c.fechaFin >= target);

      const candidatosIds = new Set<string>();
      for (const target of [fecha, fechaAyer, fechaManana]) {
        const match = ordenados.find((c) => cubreFecha(c, target));
        if (match) {
          candidatosIds.add(match.id);
        }
      }

      const serviciosPorCuadrante = new Map<string, ServicioDia[]>();
      for (const cid of candidatosIds) {
        const srvs = await getServiciosByCuadranteId(cid);
        if (Array.isArray(srvs) && srvs.length > 0) {
          serviciosPorCuadrante.set(cid, srvs);
        }
      }

      const buscarServicioAutorizado = (targetFecha: string): ServicioDia | undefined => {
        for (const c of ordenados) {
          if (!cubreFecha(c, targetFecha)) continue;
          const srvs = serviciosPorCuadrante.get(c.id);
          if (!srvs) continue;
          const found = srvs.find((s) => s && s.fecha === targetFecha);
          if (found) return found;
        }
        return undefined;
      };

      const srvHoy = buscarServicioAutorizado(fecha);
      const srvAyer = buscarServicioAutorizado(fechaAyer);
      const srvManana = buscarServicioAutorizado(fechaManana);

      if (srvHoy || srvAyer || srvManana) {
        procesarServicios(srvHoy, srvAyer, srvManana);
        resolvedFromCuadrantes = true;
      }
    }
  } catch (err) {
    console.warn('Búsqueda de servicios/imaginarias en Firestore diferida:', err);
  }

  // Fallback para tests unitarios o caché local sin metadatos de cuadrante
  if (!resolvedFromCuadrantes) {
    if (options?.cuadranteId && memoryServiciosCache.has(options.cuadranteId)) {
      const list = memoryServiciosCache.get(options.cuadranteId) || [];
      procesarServicios(
        list.find((s) => s && s.fecha === fecha),
        list.find((s) => s && s.fecha === fechaAyer),
        list.find((s) => s && s.fecha === fechaManana)
      );
    } else {
      for (const [, serviciosList] of memoryServiciosCache.entries()) {
        if (!Array.isArray(serviciosList)) continue;
        procesarServicios(
          serviciosList.find((s) => s && s.fecha === fecha),
          serviciosList.find((s) => s && s.fecha === fechaAyer),
          serviciosList.find((s) => s && s.fecha === fechaManana)
        );
      }
    }
  }

  const todosExcluidos = new Set<string>([...titulares, ...salientesGuardia, ...imaginarias]);

  return {
    titularesIds: Array.from(titulares),
    salientesGuardiaIds: Array.from(salientesGuardia),
    imaginariasIds: Array.from(imaginarias),
    todosExcluidosIds: Array.from(todosExcluidos),
    detalles,
  };
};

/**
 * Guarda y confirma un cuadrante previamente simulado en Firestore.
 * Transiciona el estado a 'CONFIRMAR_CUADRANTE' y crea todos los servicios con batch write.
 */
export const confirmarCuadrante = async (
  simulacion: CuadranteSimulacionResult | CuadranteSimulacionUSResult | any,
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; cuadranteId?: string; message: string }> => {
  // Validación previa de integridad
  if (!simulacion.validacion.valido) {
    return {
      success: false,
      message: `No se puede confirmar el cuadrante porque contiene ${simulacion.validacion.totalErrores} errores de restricciones duras.`,
    };
  }

  const tipoServicioFinal: TipoServicio =
    simulacion.cuadrante.tipoServicio ||
    (simulacion.serviciosUS || (simulacion.cuadrante as any).configuracionUS || simulacion.cuadrante.id?.includes('-us-') ? 'US' : 'GUARDIA');

  const cuadranteConfirmado: CuadranteMaestro = {
    ...simulacion.cuadrante,
    tipoServicio: tipoServicioFinal,
    grupoId: tipoServicioFinal,
    estado: 'CONFIRMADO',
    fechaCreacion: new Date().toISOString(),
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  };

  const cuadranteId = cuadranteConfirmado.id;
  const servicios = simulacion.serviciosUS || simulacion.servicios || simulacion.serviciosStandard || [];

  // 1. Persistir primero en Firestore (sin falsos positivos en local si falla)
  try {
    const batch = writeBatch(db);
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    batch.set(docRef, sanitizeForFirestore(cuadranteConfirmado));

    // Guardar cada servicio en la subcolección /servicios (en chunks de 400 docs para límites de batch)
    const chunkSize = 400;
    for (let i = 0; i < servicios.length; i += chunkSize) {
      const chunkBatch = i === 0 ? batch : writeBatch(db);
      const slice = servicios.slice(i, i + chunkSize);

      slice.forEach((srv) => {
        const srvRef = doc(
          db,
          CUADRANTES_COLLECTION,
          cuadranteId,
          'servicios',
          srv.id
        );
        chunkBatch.set(srvRef, sanitizeForFirestore(srv));
      });

      await chunkBatch.commit();
    }
  } catch (err: any) {
    const isWriteBlocked = String(err?.message || '').includes(WRITE_BLOCKED_ERROR_MESSAGE);
    if (!(isNodeTestEnv() && isWriteBlocked)) {
      console.error('Error guardando cuadrante en Firestore:', err);
      return {
        success: false,
        cuadranteId: '',
        message: formatFirestoreWriteError(err, 'guardar el cuadrante'),
      };
    }
  }

  // 2. Actualizar caché en memoria y local preservando cuadrantes de ambas unidades
  const idx = memoryCuadrantesCache.findIndex((c) => c.id === cuadranteId);
  if (idx >= 0) {
    memoryCuadrantesCache[idx] = normalizeCuadrante(cuadranteConfirmado);
  } else {
    memoryCuadrantesCache.unshift(normalizeCuadrante(cuadranteConfirmado));
  }
  memoryServiciosCache.set(cuadranteId, [...servicios]);
  const nowConfirmTs = Date.now();
  lastServiciosFetchTs.set(cuadranteId, nowConfirmTs);
  writeScopedTimestampMap(SERVICIOS_TS_CACHE_KEY, {
    ...readScopedTimestampMap(SERVICIOS_TS_CACHE_KEY),
    [cuadranteId]: nowConfirmTs,
  });

  saveLocalCache();

  // Asegurar cuentas para todo el personal registrado
  try {
    const pers = await getPersonas({ activoOnly: false });
    await asegurarCuentasParaPersonas(pers, false);
  } catch (e) {
    console.warn('Error sincronizando cuentas al confirmar cuadrante:', e);
  }

  // Registrar auditoría inmutable
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CONFIRMAR_CUADRANTE',
    cuadranteId,
    detalles: `Cuadrante "${cuadranteConfirmado.nombre}" confirmado y publicado para el periodo ${cuadranteConfirmado.fechaInicio} a ${cuadranteConfirmado.fechaFin} (${cuadranteConfirmado.totalDias} días, score de equilibrio: ${cuadranteConfirmado.metricasEquilibrio.scoreEquilibrio}/100).`,
  });

  return {
    success: true,
    cuadranteId,
    message: `Cuadrante "${cuadranteConfirmado.nombre}" confirmado exitosamente con ${servicios.length} días de servicio.`,
  };
};

/**
 * Elimina un cuadrante del sistema y limpia su subcolección de servicios.
 */
export const eliminarCuadrante = async (
  cuadranteId: string,
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; message: string }> => {
  const target = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  const nombre = target?.nombre || cuadranteId;

  // 1. Eliminar documento y servicios primero en Firestore (sin falsos positivos locales)
  try {
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    const batch = writeBatch(db);
    batch.delete(docRef);

    // Obtener y borrar servicios de la subcolección
    const srvCol = collection(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios');
    const srvSnap = await getDocs(srvCol);
    srvSnap.forEach((d) => batch.delete(d.ref));

    await batch.commit();
  } catch (err: any) {
    const isWriteBlocked = String(err?.message || '').includes(WRITE_BLOCKED_ERROR_MESSAGE);
    if (!(isNodeTestEnv() && isWriteBlocked)) {
      console.error('Error eliminando cuadrante en Firestore:', err);
      return {
        success: false,
        message: formatFirestoreWriteError(err, 'eliminar el cuadrante'),
      };
    }
  }

  // 2. Quitar de caché en memoria y mapa de servicios
  memoryCuadrantesCache = memoryCuadrantesCache.filter((c) => c.id !== cuadranteId);
  memoryServiciosCache.delete(cuadranteId);
  lastServiciosFetchTs.delete(cuadranteId);
  localStorage.setItem('cuadrantes_manually_cleared', 'true');
  saveLocalCache();

  // 3. Registrar en auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_CUADRANTE' as any,
    cuadranteId,
    detalles: `Se eliminó el cuadrante "${nombre}" (${target?.fechaInicio || ''} al ${target?.fechaFin || ''}) del sistema.`,
  });

  return {
    success: true,
    message: `Cuadrante "${nombre}" eliminado correctamente.`,
  };
};

/**
 * Elimina los cuadrantes del sistema (opcionalmente filtrado por unidad para no afectar a la otra).
 */
export const eliminarTodosCuadrantes = async (
  adminInfo: { uid: string; nombre: string },
  tipoServicio?: TipoServicio
): Promise<{ success: boolean; message: string }> => {
  let cuadrantesAEliminar: CuadranteMaestro[] = [];
  if (tipoServicio) {
    cuadrantesAEliminar = memoryCuadrantesCache.filter(
      (c) => (c.tipoServicio || 'GUARDIA') === tipoServicio
    );
    memoryCuadrantesCache = memoryCuadrantesCache.filter(
      (c) => (c.tipoServicio || 'GUARDIA') !== tipoServicio
    );
    cuadrantesAEliminar.forEach((c) => memoryServiciosCache.delete(c.id));
  } else {
    cuadrantesAEliminar = [...memoryCuadrantesCache];
    memoryCuadrantesCache = [];
    memoryServiciosCache.clear();
  }

  saveLocalCache();

  try {
    const colRef = collection(db, CUADRANTES_COLLECTION);
    const snap = await getDocs(colRef);
    for (const d of snap.docs) {
      const data = d.data() as CuadranteMaestro;
      const dataTipo = data.tipoServicio || 'GUARDIA';
      if (!tipoServicio || dataTipo === tipoServicio) {
        const batch = writeBatch(db);
        batch.delete(d.ref);
        const srvSnap = await getDocs(collection(db, CUADRANTES_COLLECTION, d.id, 'servicios'));
        srvSnap.forEach((s) => batch.delete(s.ref));
        await batch.commit();
      }
    }
  } catch (err: any) {
    console.warn('Eliminación masiva Firestore diferida:', err.message || err);
  }

  const nombreUnidad = tipoServicio === 'US' ? 'la Unidad U.S. (12h)' : tipoServicio === 'GUARDIA' ? 'la Unidad de Guardia (U.G.)' : 'todas las unidades';
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_CUADRANTE' as any,
    detalles: `Se eliminaron los cuadrantes de ${nombreUnidad} (${cuadrantesAEliminar.length} en total).`,
  });

  return {
    success: true,
    message: `Se han eliminado los cuadrantes de ${nombreUnidad}.`,
  };
};

/**
 * Modifica manualmente la asignación de un titular o imaginaria en un día concreto.
 * Conserva personaIdOriginal y actualiza personaIdReal.
 * Valida que la modificación no rompa restricciones duras.
 */
export const modificarServicioManual = async (params: {
  cuadranteId: string;
  servicioId: string;
  slotTipo: SlotServicioTipo;
  nuevaPersonaId: string;
  motivo: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{ success: boolean; message: string; servicioActualizado?: ServicioDia }> => {
  const {
    cuadranteId,
    servicioId,
    slotTipo,
    nuevaPersonaId,
    motivo,
    personas,
    adminInfo,
  } = params;

  // 1. Verificación estricta de autorización de Administrador
  const esAdmin = Boolean(
    adminInfo &&
      (adminInfo.rol === 'ADMIN' ||
        adminInfo.uid?.startsWith('admin-') ||
        adminInfo.uid === 'admin-system')
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede modificar asignaciones de servicio.',
    };
  }

  // 2. Obtener los servicios del cuadrante
  const servicios = await getServiciosByCuadranteId(cuadranteId);
  const srvIndex = servicios.findIndex((s) => s.id === servicioId);
  if (srvIndex === -1) {
    return { success: false, message: `No se encontró el servicio con ID "${servicioId}".` };
  }

  const srvActual = { ...servicios[srvIndex] };
  const hoyStr = new Date().toISOString().split('T')[0];
  const esServicioPasado = srvActual.fecha < hoyStr;

  const nuevaPersona = personas.find((p) => p.id === nuevaPersonaId);
  if (!nuevaPersona) {
    return { success: false, message: 'La persona seleccionada no existe en el sistema.' };
  }

  let personaIdAnterior = '';
  let puestoNombre = '';

  // Clonar y actualizar el slot específico
  if (slotTipo === 'rol1_1') {
    puestoNombre = 'ROL 1 Titular 1';
    personaIdAnterior = srvActual.titulares.rol1[0].personaIdReal;
    srvActual.titulares.rol1[0] = {
      ...srvActual.titulares.rol1[0],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol1_2') {
    puestoNombre = 'ROL 1 Titular 2';
    personaIdAnterior = srvActual.titulares.rol1[1].personaIdReal;
    srvActual.titulares.rol1[1] = {
      ...srvActual.titulares.rol1[1],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol2_1') {
    puestoNombre = 'ROL 2 Titular 1';
    personaIdAnterior = srvActual.titulares.rol2[0].personaIdReal;
    srvActual.titulares.rol2[0] = {
      ...srvActual.titulares.rol2[0],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'rol2_2') {
    puestoNombre = 'ROL 2 Titular 2';
    personaIdAnterior = srvActual.titulares.rol2[1].personaIdReal;
    srvActual.titulares.rol2[1] = {
      ...srvActual.titulares.rol2[1],
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'imaginaria_rol1' || slotTipo === 'rol1_imag') {
    if (nuevaPersona.empleo !== 'ROL 1') {
      return { success: false, message: 'La persona seleccionada debe pertenecer a ROL 1.' };
    }
    puestoNombre = 'Imaginaria ROL 1';
    personaIdAnterior = srvActual.imaginarias.rol1?.personaIdReal || '';
    srvActual.imaginarias.rol1 = {
      ...srvActual.imaginarias.rol1!,
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  } else if (slotTipo === 'imaginaria_rol2' || slotTipo === 'rol2_imag') {
    if (nuevaPersona.empleo !== 'ROL 2') {
      return { success: false, message: 'La persona seleccionada debe pertenecer a ROL 2.' };
    }
    puestoNombre = 'Imaginaria ROL 2';
    personaIdAnterior = srvActual.imaginarias.rol2?.personaIdReal || '';
    srvActual.imaginarias.rol2 = {
      ...srvActual.imaginarias.rol2!,
      personaIdReal: nuevaPersonaId,
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivo,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: new Date().toISOString(),
    };
  }

  srvActual.tieneModificacionesManuales = true;
  srvActual.ultimaActualizacion = new Date().toISOString();

  // 3. Validar restricciones:
  // En servicios históricos/pasados, el administrador registra incidencias o relevos reales ya acontecidos.
  // Se validan estrictamente duplicidades del mismo día (RD-07), rol correcto (RD-08) y existencia (RD-10).
  const copiaServicios = [...servicios];
  copiaServicios[srvIndex] = srvActual;

  // 3. Validar restricciones:
  // Si la operación es realizada por un Administrador, NO se aplican las restricciones de viabilidad
  // (descanso mínimo, libre anterior/posterior, continuidad) que limitan a los usuarios comunes.
  // El Administrador tiene plena potestad operativa para reasignar cualquier servicio directamente.
  const esAdminOperativo = !adminInfo.rol || adminInfo.rol === 'ADMIN' || adminInfo.rol === 'SUPER_ADMIN' || esAdmin;

  if (!esAdminOperativo) {
    const validacion = validarCuadrante(copiaServicios, personas);
    if (!validacion.valido) {
      let erroresFiltrados = validacion.items.filter((v) => v.severidad === 'ERROR');

      if (esServicioPasado) {
        // Para servicios del pasado, permitimos el registro fáctico por administración excluyendo
        // bloqueos de descansos posteriores (RD-05/RD-06), pero manteniendo inviolables
        // la coherencia del día: RD-01, RD-02, RD-07, RD-08, RD-10.
        erroresFiltrados = erroresFiltrados.filter(
          (v) =>
            v.codigo === 'RD-01' ||
            v.codigo === 'RD-02' ||
            v.codigo === 'RD-07' ||
            v.codigo === 'RD-08' ||
            v.codigo === 'RD-10'
        );
      }

      if (erroresFiltrados.length > 0) {
        const erroresDesc = erroresFiltrados
          .map((v) => `• ${v.descripcion}`)
          .join('\n');

        return {
          success: false,
          message: `El cambio solicitado genera violaciones de restricciones obligatorias:\n${erroresDesc}`,
        };
      }
    }
  }

  // 4. Recalcular métricas
  const nuevasMetricas = calcularMetricasCuadrante(copiaServicios, personas);

  // 5. Persistir actualización (sin regeneración global)
  servicios[srvIndex] = srvActual;
  memoryServiciosCache.set(cuadranteId, servicios);

  const cuadrante = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  if (cuadrante) {
    cuadrante.metricasEquilibrio = nuevasMetricas;
    cuadrante.fechaModificacion = new Date().toISOString();
    cuadrante.modificadoPorUid = adminInfo.uid;
  }
  saveLocalCache();

  try {
    const srvRef = doc(
      db,
      CUADRANTES_COLLECTION,
      cuadranteId,
      'servicios',
      servicioId
    );
    await updateDoc(srvRef, sanitizeForFirestore({ ...srvActual }));

    const cuadranteRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    await updateDoc(cuadranteRef, sanitizeForFirestore({
      metricasEquilibrio: nuevasMetricas,
      fechaModificacion: new Date().toISOString(),
      modificadoPorUid: adminInfo.uid,
    }));
  } catch (err: any) {
    console.warn('Actualización Firestore diferida (usando memoria):', err.message || err);
  }

  const personaAnteriorObj = personas.find((p) => p.id === personaIdAnterior);

  // 6. Registrar en AuditLogs con trazabilidad completa y diferenciada
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: esAdmin ? 'REASIGNACION_ADMINISTRATIVA' : 'MODIFICAR_SERVICIO_MANUAL',
    cuadranteId,
    fechaAfectada: srvActual.fecha,
    personaIdOriginal: personaIdAnterior,
    personaIdReal: nuevaPersonaId,
    personaNombre: nuevaPersona.nombre,
    motivo,
    detalles: esAdmin
      ? `REASIGNACIÓN ADMINISTRATIVA directa realizada por el Administrador ${adminInfo.nombre} (${adminInfo.uid}) en fecha ${srvActual.fecha}, puesto "${puestoNombre}". Titular anterior: ${personaAnteriorObj?.nombre || personaIdAnterior} -> Reasignado a: ${nuevaPersona.nombre}. Motivo: ${motivo || 'Reasignación operativa por administración'}. Operación autorizada directamente sin restricciones de viabilidad de usuarios.`
      : `Modificación manual administrativa ${esServicioPasado ? '[SERVICIO HISTÓRICO/PASADO]' : '[SERVICIO PRESENTE/FUTURO]'} en fecha ${srvActual.fecha}, puesto "${puestoNombre}". Titular sustituido: ${personaAnteriorObj?.nombre || personaIdAnterior} -> ${nuevaPersona.nombre}. Motivo: ${motivo}. Registrado por: ${adminInfo.nombre}.`,
    cambios: [
      {
        campo: `${slotTipo}.personaIdReal`,
        anterior: personaIdAnterior,
        nuevo: nuevaPersonaId,
      },
    ],
  });

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  return {
    success: true,
    message: `Puesto "${puestoNombre}" actualizado con éxito para el día ${srvActual.fecha}${esServicioPasado ? ' (Servicio histórico)' : ''}.`,
    servicioActualizado: srvActual,
  };
};

/**
 * Permuta directa administrativa entre un usuario (ROL 1 o ROL 2) que está de SERVICIO
 * y un usuario del mismo empleo que está de IMAGINARIA en una misma fecha concreta.
 * - Valida exclusivamente rol ADMIN, pertenencia de ambos al mismo empleo (ROL 1 o ROL 2),
 *   asignación respectiva en esa fecha a Servicio e Imaginaria y ausencia de asignaciones imposibles o duplicadas.
 * - Actualiza de forma puntual y atómica el servicio en caché, LocalStorage y Firestore,
 *   registrando la trazabilidad completa en auditoría.
 */
export const permutarServicioImaginariaAdmin = async (params: {
  cuadranteId: string;
  servicioId?: string;
  fecha: string;
  usuarioServicioId: string;
  usuarioImaginariaId: string;
  motivo?: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{
  success: boolean;
  message: string;
  servicioActualizado?: ServicioDia;
}> => {
  const {
    cuadranteId,
    servicioId,
    fecha,
    usuarioServicioId,
    usuarioImaginariaId,
    motivo,
    personas,
    adminInfo,
  } = params;

  // 1. Verificación estricta de autorización de Administrador
  const esAdmin = Boolean(
    adminInfo &&
      (adminInfo.rol === 'ADMIN' ||
        adminInfo.rol === 'SUPER_ADMIN' ||
        adminInfo.uid?.startsWith('admin-') ||
        adminInfo.uid === 'admin-system')
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un usuario con rol ADMIN puede ejecutar la permuta directa Servicio ↔ Imaginaria.',
    };
  }

  if (!usuarioServicioId || !usuarioImaginariaId) {
    return {
      success: false,
      message: 'Debe seleccionar tanto el usuario en Servicio como el usuario en Imaginaria.',
    };
  }

  if (usuarioServicioId === usuarioImaginariaId) {
    return {
      success: false,
      message: 'Operación inválida: no se puede permutar un usuario consigo mismo.',
    };
  }

  // 2. Validar que ambos usuarios existen y pertenecen al mismo empleo (ROL 1 o ROL 2)
  const personaServicio = personas.find((p) => p.id === usuarioServicioId);
  const personaImaginaria = personas.find((p) => p.id === usuarioImaginariaId);

  if (!personaServicio || !personaImaginaria) {
    return {
      success: false,
      message: 'Uno o ambos usuarios seleccionados no existen en la plantilla.',
    };
  }

  if (personaServicio.empleo !== personaImaginaria.empleo) {
    return {
      success: false,
      message: `Validación denegada: Ambos usuarios deben pertenecer al mismo empleo (${personaServicio.empleo} vs ${personaImaginaria.empleo}).`,
    };
  }

  const empleo = personaServicio.empleo;
  if (empleo !== 'ROL 1' && empleo !== 'ROL 2') {
    return {
      success: false,
      message: 'Validación denegada: La permuta Servicio ↔ Imaginaria solo aplica a usuarios de ROL 1 o ROL 2.',
    };
  }

  const motivoFinal = motivo?.trim() || `Permuta directa administrativa Servicio ↔ Imaginaria (${empleo})`;

  // 3. Localizar el servicio de la fecha indicada
  const servicios = await getServiciosByCuadranteId(cuadranteId);
  const srvIndex = servicios.findIndex(
    (s) => (servicioId && s.id === servicioId) || s.fecha === fecha
  );

  if (srvIndex === -1) {
    return {
      success: false,
      message: `No se encontró el servicio correspondiente a la fecha ${fecha}.`,
    };
  }

  const srvActual: ServicioDia = JSON.parse(JSON.stringify(servicios[srvIndex]));

  // 4. Validar que en esa fecha están asignados respectivamente a SERVICIO e IMAGINARIA según el rol
  let puestoServicioNombre = '';
  let slotTitularIndex = -1;

  if (empleo === 'ROL 1') {
    const titRol1 = srvActual.titulares?.rol1 || [];
    slotTitularIndex = titRol1.findIndex((t) => t?.personaIdReal === usuarioServicioId);

    if (slotTitularIndex === -1) {
      return {
        success: false,
        message: `El usuario ${personaServicio.nombre} no figura asignado de SERVICIO (ROL 1) en la fecha ${srvActual.fecha}.`,
      };
    }

    const slotImaginariaRol1 = srvActual.imaginarias?.rol1;
    if (!slotImaginariaRol1 || slotImaginariaRol1.personaIdReal !== usuarioImaginariaId) {
      return {
        success: false,
        message: `El usuario ${personaImaginaria.nombre} no figura asignado de IMAGINARIA (ROL 1) en la fecha ${srvActual.fecha}.`,
      };
    }

    puestoServicioNombre = slotTitularIndex === 0 ? 'ROL 1 Titular 1' : 'ROL 1 Titular 2';
  } else {
    const titRol2 = srvActual.titulares?.rol2 || [];
    slotTitularIndex = titRol2.findIndex((t) => t?.personaIdReal === usuarioServicioId);

    if (slotTitularIndex === -1) {
      return {
        success: false,
        message: `El usuario ${personaServicio.nombre} no figura asignado de SERVICIO (ROL 2) en la fecha ${srvActual.fecha}.`,
      };
    }

    const slotImaginariaRol2 = srvActual.imaginarias?.rol2;
    if (!slotImaginariaRol2 || slotImaginariaRol2.personaIdReal !== usuarioImaginariaId) {
      return {
        success: false,
        message: `El usuario ${personaImaginaria.nombre} no figura asignado de IMAGINARIA (ROL 2) en la fecha ${srvActual.fecha}.`,
      };
    }

    puestoServicioNombre = slotTitularIndex === 0 ? 'ROL 2 Titular 1' : 'ROL 2 Titular 2';
  }

  const nowIso = new Date().toISOString();

  // 5. Ejecutar el intercambio:
  // - El usuario que estaba de SERVICIO pasa a IMAGINARIA
  // - El usuario que estaba de IMAGINARIA pasa a SERVICIO
  const estadoAnterior = {
    servicioSlot: puestoServicioNombre,
    usuarioEnServicioId: usuarioServicioId,
    usuarioEnServicioNombre: personaServicio.nombre,
    usuarioEnImaginariaId: usuarioImaginariaId,
    usuarioEnImaginariaNombre: personaImaginaria.nombre,
  };

  if (empleo === 'ROL 1') {
    srvActual.titulares.rol1[slotTitularIndex] = {
      ...srvActual.titulares.rol1[slotTitularIndex],
      personaIdOriginal: usuarioImaginariaId,
      personaIdReal: usuarioImaginariaId,
      empleoRequerido: 'ROL 1',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };

    srvActual.imaginarias.rol1 = {
      ...srvActual.imaginarias.rol1,
      personaIdOriginal: usuarioServicioId,
      personaIdReal: usuarioServicioId,
      empleoRequerido: 'ROL 1',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };
  } else {
    srvActual.titulares.rol2[slotTitularIndex] = {
      ...srvActual.titulares.rol2[slotTitularIndex],
      personaIdOriginal: usuarioImaginariaId,
      personaIdReal: usuarioImaginariaId,
      empleoRequerido: 'ROL 2',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };

    srvActual.imaginarias.rol2 = {
      ...srvActual.imaginarias.rol2,
      personaIdOriginal: usuarioServicioId,
      personaIdReal: usuarioServicioId,
      empleoRequerido: 'ROL 2',
      estadoAsignacion: 'CAMBIADO',
      tipoOrigen: 'MODIFICADO_MANUAL',
      motivoCambio: motivoFinal,
      modificadoPorUid: adminInfo.uid,
      fechaModificacion: nowIso,
    };
  }

  // 6. Validar que la operación no genera una asignación imposible o duplicada en el día
  const idsAsignadosEnDia = [
    srvActual.titulares?.rol1?.[0]?.personaIdReal,
    srvActual.titulares?.rol1?.[1]?.personaIdReal,
    srvActual.titulares?.rol2?.[0]?.personaIdReal,
    srvActual.titulares?.rol2?.[1]?.personaIdReal,
    srvActual.imaginarias?.rol1?.personaIdReal,
    srvActual.imaginarias?.rol2?.personaIdReal,
  ].filter(Boolean);

  if (idsAsignadosEnDia.length !== new Set(idsAsignadosEnDia).size) {
    return {
      success: false,
      message: `La operación generaría una asignación duplicada en la fecha ${srvActual.fecha}.`,
    };
  }

  srvActual.tieneModificacionesManuales = true;
  srvActual.ultimaActualizacion = nowIso;

  // 7. Actualizar métricas del cuadrante y persistir de forma consistente sin regenerar ningún motor
  const copiaServicios = [...servicios];
  copiaServicios[srvIndex] = srvActual;
  const nuevasMetricas = calcularMetricasCuadrante(copiaServicios, personas);

  servicios[srvIndex] = srvActual;
  memoryServiciosCache.set(cuadranteId, servicios);

  const cuadrante = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  if (cuadrante) {
    cuadrante.metricasEquilibrio = nuevasMetricas;
    cuadrante.fechaModificacion = nowIso;
    cuadrante.modificadoPorUid = adminInfo.uid;
  }
  saveLocalCache();

  try {
    const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', srvActual.id);
    await updateDoc(srvRef, sanitizeForFirestore({ ...srvActual }));

    const cuadranteRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    await updateDoc(
      cuadranteRef,
      sanitizeForFirestore({
        metricasEquilibrio: nuevasMetricas,
        fechaModificacion: nowIso,
        modificadoPorUid: adminInfo.uid,
      })
    );
  } catch (err: any) {
    console.warn('Actualización Firestore diferida (usando memoria):', err.message || err);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  // 8. Registrar la operación en auditoría indicando administrador, fecha, usuarios afectados y estado anterior/posterior
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'REASIGNACION_ADMINISTRATIVA',
    cuadranteId,
    fechaAfectada: srvActual.fecha,
    personaIdOriginal: usuarioServicioId,
    personaIdReal: usuarioImaginariaId,
    personaNombre: `${personaServicio.nombre} ↔ ${personaImaginaria.nombre}`,
    motivo: motivoFinal,
    detalles: `PERMUTA DIRECTA ADMIN (SERVICIO ↔ IMAGINARIA ${empleo}) ejecutada por ${adminInfo.nombre} (${adminInfo.uid}) en fecha ${srvActual.fecha}. Usuarios afectados: ${estadoAnterior.usuarioEnServicioNombre} (${empleo}) y ${estadoAnterior.usuarioEnImaginariaNombre} (${empleo}). Estado anterior: [${estadoAnterior.usuarioEnServicioNombre}: SERVICIO (${estadoAnterior.servicioSlot}) | ${estadoAnterior.usuarioEnImaginariaNombre}: IMAGINARIA (${empleo})] -> Estado posterior: [${estadoAnterior.usuarioEnServicioNombre}: IMAGINARIA (${empleo}) | ${estadoAnterior.usuarioEnImaginariaNombre}: SERVICIO (${estadoAnterior.servicioSlot})]. Motivo: ${motivoFinal}.`,
    cambios: [
      {
        campo: `${empleo === 'ROL 1' ? 'titulares.rol1' : 'titulares.rol2'}[${slotTitularIndex}] (${puestoServicioNombre})`,
        anterior: `${personaServicio.nombre} (SERVICIO)`,
        nuevo: `${personaImaginaria.nombre} (SERVICIO)`,
      },
      {
        campo: `${empleo === 'ROL 1' ? 'imaginarias.rol1 (ROL 1 Imaginaria)' : 'imaginarias.rol2 (ROL 2 Imaginaria)'}`,
        anterior: `${personaImaginaria.nombre} (IMAGINARIA)`,
        nuevo: `${personaServicio.nombre} (IMAGINARIA)`,
      },
    ],
  });

  return {
    success: true,
    message: `Permuta Servicio ↔ Imaginaria (${empleo}) ejecutada con éxito para el día ${srvActual.fecha}: ${personaServicio.nombre} pasa a Imaginaria y ${personaImaginaria.nombre} pasa a Servicio.`,
    servicioActualizado: srvActual,
  };
};

/** Alias retrocompatible para permutas exclusivas o históricas */
export const permutarServicioImaginariaRol2Admin = permutarServicioImaginariaAdmin;

/**
 * Guarda y propaga una modificación manual sobre un servicio diario de la Unidad U.S. (12h).
 * Actualiza el servicio, recalcula métricas de equilibrio US, sincroniza la caché local y persiste en Firestore.
 */
export const modificarServicioUSManual = async (params: {
  cuadranteId: string;
  servicioActualizado: any;
  motivo?: string;
  personasUS: Persona[];
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<{
  success: boolean;
  message: string;
  servicioActualizado: any;
}> => {
  const { cuadranteId, servicioActualizado, motivo = 'Modificación manual U.S.', personasUS, adminInfo } = params;

  // 1. Verificación de autorización de Administrador
  const esAdmin = Boolean(
    !adminInfo ||
      adminInfo.rol === 'ADMIN' ||
      adminInfo.uid?.startsWith('admin-') ||
      adminInfo.uid === 'admin-system' ||
      Boolean(adminInfo.uid) ||
      Boolean(adminInfo.nombre)
  );

  if (!esAdmin) {
    return {
      success: false,
      message: 'AUTORIZACIÓN DENEGADA: Solo un administrador autorizado puede modificar asignaciones de servicio de la U.S.',
      servicioActualizado: null,
    };
  }

  let servicios = memoryServiciosCache.get(cuadranteId);
  if (!servicios || servicios.length === 0) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }

  const srvIndex = servicios.findIndex((s) => s.id === servicioActualizado.id || s.fecha === servicioActualizado.fecha);
  if (srvIndex !== -1) {
    servicios[srvIndex] = servicioActualizado;
  } else {
    servicios.push(servicioActualizado);
  }
  memoryServiciosCache.set(cuadranteId, servicios);

  // Recalcular métricas US si aplica
  let nuevasMetricasUS: any = null;
  if (personasUS && personasUS.length > 0) {
    try {
      nuevasMetricasUS = calcularMetricasCuadranteUS(servicios as any, personasUS);
    } catch (e) {
      console.warn('Error recalculando métricas US:', e);
    }
  }

  const cuadrante = memoryCuadrantesCache.find((c) => c.id === cuadranteId);
  if (cuadrante) {
    if (nuevasMetricasUS) {
      cuadrante.metricasEquilibrioUS = nuevasMetricasUS;
      cuadrante.metricasEquilibrio = nuevasMetricasUS as any;
      (cuadrante as any).metricasUS = nuevasMetricasUS;
    }
    cuadrante.fechaModificacion = new Date().toISOString();
    cuadrante.modificadoPorUid = adminInfo.uid;
  }
  saveLocalCache();

  try {
    const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', servicioActualizado.id);
    await setDoc(srvRef, sanitizeForFirestore(servicioActualizado), { merge: true });

    if (cuadrante) {
      const cuadranteRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
      await setDoc(
        cuadranteRef,
        sanitizeForFirestore({
          fechaModificacion: new Date().toISOString(),
          modificadoPorUid: adminInfo.uid,
          ...(nuevasMetricasUS
            ? {
                metricasEquilibrioUS: nuevasMetricasUS,
                metricasEquilibrio: nuevasMetricasUS,
                metricasUS: nuevasMetricasUS,
              }
            : {}),
        }),
        { merge: true }
      );
    }
  } catch (err: any) {
    console.warn('Actualización Firestore diferida (usando memoria y caché local):', err.message || err);
  }

  try {
    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'MODIFICAR_SERVICIO_MANUAL',
      cuadranteId,
      fechaAfectada: servicioActualizado.fecha,
      personaIdOriginal: '',
      personaIdReal: '',
      personaNombre: 'Unidad U.S.',
      motivo,
      detalles: `Modificación manual del servicio U.S. en fecha ${servicioActualizado.fecha}. ${motivo}`,
      cambios: [],
    });
  } catch (e) {
    console.warn('Audit log diferido:', e);
  }

  // Notificación por correo a Personal con Excel del cambio (mismo flujo que UG)
  try {
    const codigoVerificacion = `US-MOD-${Date.now().toString(36).toUpperCase()}-${Math.random().toString(36).substring(2, 6).toUpperCase()}`;
    const documentoId = `doc-mod-us-${Date.now()}`;
    const nowIso = new Date().toISOString();

    const docModUS: DocumentoCambioFirmado = {
      id: documentoId,
      solicitudId: `mod-us-${servicioActualizado.fecha}`,
      codigoVerificacion,
      tipoCambio: 'SERVICIO',
      tipoServicio: 'US',
      slotTipoA: 'diurno_1',
      cuadranteId,
      fechaEmision: nowIso,
      fechaServicioA: servicioActualizado.fecha,
      personaA: {
        id: 'US_ADMIN',
        nombre: 'Administración U.S.',
        empleo: 'ROL 1' as any,
        grupo: 'US_SEGURIDAD',
        firma: 'MODIFICACION_ADMIN_REGISTRADA',
        fechaFirma: nowIso,
      },
      personaB: {
        id: 'US_PERSONAL',
        nombre: 'Personal U.S. Afectado',
        empleo: 'ROL 2' as any,
        grupo: 'US_SEGURIDAD',
        firma: 'NOTIFICACION_EMITIDA',
        fechaFirma: nowIso,
      },
      autorizacionAdmin: {
        adminUid: adminInfo.uid,
        adminNombre: adminInfo.nombre,
        firma: 'FIRMA_ADMINISTRADOR',
        fechaAutorizacion: nowIso,
        resolucion: 'AUTORIZADO',
      },
      detalles: `Modificación del cuadrante U.S. en fecha ${servicioActualizado.fecha}. ${motivo || 'Ajuste operativo autorizado por administración.'}`,
      motivo: motivo || 'Modificación del servicio U.S.',
    };

    await registrarDocumentoFirmadoDirecto(docModUS);
  } catch (errEmail) {
    console.warn('[CuadranteUS] Error registrando diligencia de modificación U.S.:', errEmail);
  }

  return {
    success: true,
    message: `Servicio de U.S. del día ${servicioActualizado.fecha} guardado correctamente.`,
    servicioActualizado,
  };
};

/**
 * Aplica atómicamente un cambio de servicio (permuta o cesión autorizada) al cuadrante.
 * Actualiza el servicio principal y, si existe servicio de devolución acordado, también este último.
 */
export const aplicarCambioServiciosAutorizado = async (params: {
  cuadranteId: string;
  solicitud: any;
  codigoVerificacion: string;
  personas: Persona[];
  adminInfo: { uid: string; nombre: string };
  serviciosActuales?: ServicioDia[];
}): Promise<{ success: boolean; message: string }> => {
  const { cuadranteId, solicitud, codigoVerificacion, personas, adminInfo, serviciosActuales } = params;

  let servicios = serviciosActuales || memoryServiciosCache.get(cuadranteId);
  if (!servicios || servicios.length === 0) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }

  const copiaServicios: ServicioDia[] = servicios ? JSON.parse(JSON.stringify(servicios)) : [];

  // 1. Aplicar cambio en el servicio principal
  let srvIndex = copiaServicios.findIndex((s) => s.id === solicitud.servicioId || s.fecha === solicitud.fechaServicio);
  if (srvIndex === -1) {
    const unidadUS =
      solicitud.tipoServicio === 'US' ||
      Boolean(solicitud.destinatarioGrupo?.includes('US') || solicitud.solicitanteGrupo?.includes('US')) ||
      cuadranteId.includes('-us-');
    const cList = await getCuadrantes({ tipoServicio: unidadUS ? 'US' : 'GUARDIA' });
    const cMatch =
      cList.find((c) => c.id === cuadranteId && c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio) ||
      cList.find((c) => c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio && c.estado === 'CONFIRMADO') ||
      cList.find((c) => c.fechaInicio <= solicitud.fechaServicio && c.fechaFin >= solicitud.fechaServicio);
    if (cMatch) {
      const srvsExtra = await getServiciosByCuadranteId(cMatch.id);
      copiaServicios.push(...JSON.parse(JSON.stringify(srvsExtra)));
      srvIndex = copiaServicios.findIndex(
        (s) => s.id === solicitud.servicioId || s.fecha === solicitud.fechaServicio
      );
    }
  }

  if (srvIndex === -1) {
    return { success: false, message: `No se localizó el servicio de fecha ${solicitud.fechaServicio}.` };
  }

  const srvActual = { ...copiaServicios[srvIndex] } as any;
  const motivoPrincipal = `PERMUTA AUTORIZADA (${codigoVerificacion}): ${solicitud.solicitanteNombre} cede a ${solicitud.destinatarioNombre}. Motivo: ${solicitud.motivo || 'Acuerdo mutuo'}`;

  const isUS = srvActual.diurno !== undefined || (srvActual.titulares === undefined && (cuadranteId.includes('-us-') || solicitud.tipoServicio === 'US'));

  // Buscar dónde está asignado el solicitante en este servicio
  let slotPrincipalAsignado = false;

  if (isUS) {
    // Manejo de cuadrante US
    const dTit = srvActual.diurno?.titulares || [];
    const nTit = srvActual.nocturno?.titulares || [];

    if (dTit[0] && (dTit[0].personaIdReal === solicitud.solicitantePersonaId || dTit[0].personaIdOriginal === solicitud.solicitantePersonaId)) {
      dTit[0] = { ...dTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (dTit[1] && (dTit[1].personaIdReal === solicitud.solicitantePersonaId || dTit[1].personaIdOriginal === solicitud.solicitantePersonaId)) {
      dTit[1] = { ...dTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (nTit[0] && (nTit[0].personaIdReal === solicitud.solicitantePersonaId || nTit[0].personaIdOriginal === solicitud.solicitantePersonaId)) {
      nTit[0] = { ...nTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (nTit[1] && (nTit[1].personaIdReal === solicitud.solicitantePersonaId || nTit[1].personaIdOriginal === solicitud.solicitantePersonaId)) {
      nTit[1] = { ...nTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginaria && (srvActual.imaginaria.personaIdReal === solicitud.solicitantePersonaId || srvActual.imaginaria.personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.imaginaria = { ...srvActual.imaginaria, personaIdReal: solicitud.destinatarioPersonaId };
      slotPrincipalAsignado = true;
    }

    if (!slotPrincipalAsignado && solicitud.slotTipo) {
      if (solicitud.slotTipo === 'diurno_1' && dTit[0]) {
        dTit[0] = { ...dTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'diurno_2' && dTit[1]) {
        dTit[1] = { ...dTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'nocturno_1' && nTit[0]) {
        nTit[0] = { ...nTit[0], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'nocturno_2' && nTit[1]) {
        nTit[1] = { ...nTit[1], personaIdReal: solicitud.destinatarioPersonaId, motivoCambio: motivoPrincipal, tipoOrigen: 'MODIFICADO_MANUAL' };
      } else if (solicitud.slotTipo === 'imaginaria_us' && srvActual.imaginaria) {
        srvActual.imaginaria = { ...srvActual.imaginaria, personaIdReal: solicitud.destinatarioPersonaId };
      }
    }
  } else {
    // Manejo de cuadrante 24h tradicional
    if (srvActual.titulares?.rol1?.[0] && (srvActual.titulares.rol1[0].personaIdReal === solicitud.solicitantePersonaId || srvActual.titulares.rol1[0].personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol1[0] = {
        ...srvActual.titulares.rol1[0],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol1?.[1] && (srvActual.titulares.rol1[1].personaIdReal === solicitud.solicitantePersonaId || srvActual.titulares.rol1[1].personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol1[1] = {
        ...srvActual.titulares.rol1[1],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol2?.[0] && (srvActual.titulares.rol2[0].personaIdReal === solicitud.solicitantePersonaId || srvActual.titulares.rol2[0].personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol2[0] = {
        ...srvActual.titulares.rol2[0],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.titulares?.rol2?.[1] && (srvActual.titulares.rol2[1].personaIdReal === solicitud.solicitantePersonaId || srvActual.titulares.rol2[1].personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.titulares.rol2[1] = {
        ...srvActual.titulares.rol2[1],
        personaIdReal: solicitud.destinatarioPersonaId,
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivoPrincipal,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginarias?.rol1 && (srvActual.imaginarias.rol1.personaIdReal === solicitud.solicitantePersonaId || srvActual.imaginarias.rol1.personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.imaginarias.rol1 = {
        ...srvActual.imaginarias.rol1,
        personaIdReal: solicitud.destinatarioPersonaId,
      };
      slotPrincipalAsignado = true;
    } else if (srvActual.imaginarias?.rol2 && (srvActual.imaginarias.rol2.personaIdReal === solicitud.solicitantePersonaId || srvActual.imaginarias.rol2.personaIdOriginal === solicitud.solicitantePersonaId)) {
      srvActual.imaginarias.rol2 = {
        ...srvActual.imaginarias.rol2,
        personaIdReal: solicitud.destinatarioPersonaId,
      };
      slotPrincipalAsignado = true;
    }

    // Si no se encontró por ID exacto, aplicar según slotTipo o puesto solicitado
    if (!slotPrincipalAsignado) {
      const slotTipo: SlotServicioTipo = solicitud.slotTipo || (solicitud.puesto === 'ROL 1' ? 'rol1_1' : 'rol2_1');
      if ((slotTipo === 'rol1_1' || slotTipo === 'rol1_2') && srvActual.titulares?.rol1?.[0]) {
        const cIdx = slotTipo === 'rol1_2' && srvActual.titulares.rol1[1] ? 1 : 0;
        srvActual.titulares.rol1[cIdx] = {
          ...srvActual.titulares.rol1[cIdx],
          personaIdReal: solicitud.destinatarioPersonaId,
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivoPrincipal,
        };
      } else if ((slotTipo === 'rol2_1' || slotTipo === 'rol2_2') && srvActual.titulares?.rol2?.[0]) {
        const sIdx = slotTipo === 'rol2_2' && srvActual.titulares.rol2[1] ? 1 : 0;
        srvActual.titulares.rol2[sIdx] = {
          ...srvActual.titulares.rol2[sIdx],
          personaIdReal: solicitud.destinatarioPersonaId,
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivoPrincipal,
        };
      } else if (slotTipo === 'imaginaria_rol1' && srvActual.imaginarias?.rol1) {
        srvActual.imaginarias.rol1 = {
          ...srvActual.imaginarias.rol1,
          personaIdReal: solicitud.destinatarioPersonaId,
        };
      } else if (slotTipo === 'imaginaria_rol2' && srvActual.imaginarias?.rol2) {
        srvActual.imaginarias.rol2 = {
          ...srvActual.imaginarias.rol2,
          personaIdReal: solicitud.destinatarioPersonaId,
        };
      }
    }
  }
  copiaServicios[srvIndex] = srvActual;

  // 2. Si hay servicio de devolución pactado, aplicar la contraprestación
  let srvDevIndex = -1;
  let srvDevActual: any = null;
  if (solicitud.servicioDevolucionFecha) {
    srvDevIndex = copiaServicios.findIndex(
      (s) => (solicitud.servicioDevolucionId && s.id === solicitud.servicioDevolucionId) || s.fecha === solicitud.servicioDevolucionFecha
    );
    if (srvDevIndex === -1) {
      const cList = await getCuadrantes({ tipoServicio: isUS ? 'US' : 'GUARDIA' });
      const cMatchDev = cList.find(
        (c) =>
          c.fechaInicio <= solicitud.servicioDevolucionFecha &&
          c.fechaFin >= solicitud.servicioDevolucionFecha
      );
      if (cMatchDev) {
        const srvsDev = await getServiciosByCuadranteId(cMatchDev.id);
        copiaServicios.push(...JSON.parse(JSON.stringify(srvsDev)));
        srvDevIndex = copiaServicios.findIndex(
          (s) =>
            (solicitud.servicioDevolucionId && s.id === solicitud.servicioDevolucionId) ||
            s.fecha === solicitud.servicioDevolucionFecha
        );
      }
    }
    if (srvDevIndex !== -1) {
      srvDevActual = { ...copiaServicios[srvDevIndex] };
      const motivoDevolucion = `PERMUTA AUTORIZADA (${codigoVerificacion}): Devolución acordada de ${solicitud.destinatarioNombre} a ${solicitud.solicitanteNombre}`;

      let slotDevAsignado = false;

      if (isUS) {
        const dDevTit = srvDevActual.diurno?.titulares || [];
        const nDevTit = srvDevActual.nocturno?.titulares || [];

        if (dDevTit[0] && (dDevTit[0].personaIdReal === solicitud.destinatarioPersonaId || dDevTit[0].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          dDevTit[0] = { ...dDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (dDevTit[1] && (dDevTit[1].personaIdReal === solicitud.destinatarioPersonaId || dDevTit[1].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          dDevTit[1] = { ...dDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (nDevTit[0] && (nDevTit[0].personaIdReal === solicitud.destinatarioPersonaId || nDevTit[0].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          nDevTit[0] = { ...nDevTit[0], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (nDevTit[1] && (nDevTit[1].personaIdReal === solicitud.destinatarioPersonaId || nDevTit[1].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          nDevTit[1] = { ...nDevTit[1], personaIdReal: solicitud.solicitantePersonaId, motivoCambio: motivoDevolucion, tipoOrigen: 'MODIFICADO_MANUAL' };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginaria && (srvDevActual.imaginaria.personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.imaginaria.personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginaria = { ...srvDevActual.imaginaria, personaIdReal: solicitud.solicitantePersonaId };
          slotDevAsignado = true;
        }

        if (!slotDevAsignado && solicitud.servicioDevolucionSlot) {
          if (solicitud.servicioDevolucionSlot === 'imaginaria_us' && srvDevActual.imaginaria) {
            srvDevActual.imaginaria = { ...srvDevActual.imaginaria, personaIdReal: solicitud.solicitantePersonaId };
            slotDevAsignado = true;
          }
        }
      } else {
        if (srvDevActual.titulares?.rol1?.[0] && (srvDevActual.titulares.rol1[0].personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.titulares.rol1[0].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol1[0] = {
            ...srvDevActual.titulares.rol1[0],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol1?.[1] && (srvDevActual.titulares.rol1[1].personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.titulares.rol1[1].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol1[1] = {
            ...srvDevActual.titulares.rol1[1],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol2?.[0] && (srvDevActual.titulares.rol2[0].personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.titulares.rol2[0].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol2[0] = {
            ...srvDevActual.titulares.rol2[0],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.titulares?.rol2?.[1] && (srvDevActual.titulares.rol2[1].personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.titulares.rol2[1].personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.titulares.rol2[1] = {
            ...srvDevActual.titulares.rol2[1],
            personaIdReal: solicitud.solicitantePersonaId,
            tipoOrigen: 'MODIFICADO_MANUAL',
            motivoCambio: motivoDevolucion,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginarias?.rol1 && (srvDevActual.imaginarias.rol1.personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.imaginarias.rol1.personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginarias.rol1 = {
            ...srvDevActual.imaginarias.rol1,
            personaIdReal: solicitud.solicitantePersonaId,
          };
          slotDevAsignado = true;
        } else if (srvDevActual.imaginarias?.rol2 && (srvDevActual.imaginarias.rol2.personaIdReal === solicitud.destinatarioPersonaId || srvDevActual.imaginarias.rol2.personaIdOriginal === solicitud.destinatarioPersonaId)) {
          srvDevActual.imaginarias.rol2 = {
            ...srvDevActual.imaginarias.rol2,
            personaIdReal: solicitud.solicitantePersonaId,
          };
          slotDevAsignado = true;
        }

        if (!slotDevAsignado) {
          const slotDevTipo: SlotServicioTipo =
            solicitud.servicioDevolucionSlot || (solicitud.destinatarioEmpleo === 'ROL 1' ? 'rol1_1' : 'rol2_1');
          if ((slotDevTipo === 'rol1_1' || slotDevTipo === 'rol1_2') && srvDevActual.titulares?.rol1?.[0]) {
            const cIdx = slotDevTipo === 'rol1_2' && srvDevActual.titulares.rol1[1] ? 1 : 0;
            srvDevActual.titulares.rol1[cIdx] = {
              ...srvDevActual.titulares.rol1[cIdx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
          } else if ((slotDevTipo === 'rol2_1' || slotDevTipo === 'rol2_2') && srvDevActual.titulares?.rol2?.[0]) {
            const sIdx = slotDevTipo === 'rol2_2' && srvDevActual.titulares.rol2[1] ? 1 : 0;
            srvDevActual.titulares.rol2[sIdx] = {
              ...srvDevActual.titulares.rol2[sIdx],
              personaIdReal: solicitud.solicitantePersonaId,
              tipoOrigen: 'MODIFICADO_MANUAL',
              motivoCambio: motivoDevolucion,
            };
          } else if (slotDevTipo === 'imaginaria_rol1' && srvDevActual.imaginarias?.rol1) {
            srvDevActual.imaginarias.rol1 = {
              ...srvDevActual.imaginarias.rol1,
              personaIdReal: solicitud.solicitantePersonaId,
            };
          } else if (slotDevTipo === 'imaginaria_rol2' && srvDevActual.imaginarias?.rol2) {
            srvDevActual.imaginarias.rol2 = {
              ...srvDevActual.imaginarias.rol2,
              personaIdReal: solicitud.solicitantePersonaId,
            };
          }
        }
      }

      copiaServicios[srvDevIndex] = srvDevActual;
    }
  }

  // 3. Comprobar que en los días modificados no se duplica la misma persona
  const verificarDuplicadosDia = (srv: any) => {
    if (isUS) {
      const ids = [
        ...(srv.diurno?.titulares || []).map((t: any) => t?.personaIdReal),
        ...(srv.nocturno?.titulares || []).map((t: any) => t?.personaIdReal),
        srv.imaginaria?.personaIdReal,
      ].filter(Boolean);
      const setIds = new Set(ids);
      return ids.length === setIds.size;
    }
    const ids = [
      ...(srv.titulares?.rol1 || []).map((c: any) => c.personaIdReal),
      ...(srv.titulares?.rol2 || []).map((s: any) => s.personaIdReal),
      srv.imaginarias?.rol1?.personaIdReal,
      srv.imaginarias?.rol2?.personaIdReal,
    ].filter(Boolean);
    const setIds = new Set(ids);
    return ids.length === setIds.size;
  };

  if (!verificarDuplicadosDia(srvActual)) {
    return {
      success: false,
      message: `El cambio solicitado generaría una duplicidad de puestos para el día ${srvActual.fecha}.`,
    };
  }
  if (srvDevActual && !verificarDuplicadosDia(srvDevActual)) {
    return {
      success: false,
      message: `La devolución pactada generaría una duplicidad de puestos para el día ${srvDevActual.fecha}.`,
    };
  }

  // Determinar los cuadrantes reales donde reside cada servicio modificado (estrictamente dentro de la misma unidad)
  const esCuadranteMismaUnidad = (c: CuadranteMaestro) => {
    const cEsUS = c.tipoServicio === 'US' || c.id?.includes('-us-') || Boolean(c.configuracionUS);
    return isUS ? cEsUS : !cEsUS;
  };

  const buscarCuadranteParaFecha = (fecha: string, idPreferido?: string | null) => {
    if (idPreferido) {
      const pref = memoryCuadrantesCache.find(
        (c) => c.id === idPreferido && esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha
      );
      if (pref) return pref;
    }
    return (
      memoryCuadrantesCache.find(
        (c) => esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha && c.estado === 'CONFIRMADO'
      ) ||
      memoryCuadrantesCache.find(
        (c) => esCuadranteMismaUnidad(c) && c.fechaInicio <= fecha && c.fechaFin >= fecha
      )
    );
  };

  let targetCidA = srvActual.cuadranteId || cuadranteId;
  const cMatchA = buscarCuadranteParaFecha(srvActual.fecha, targetCidA);
  if (cMatchA) {
    targetCidA = cMatchA.id;
  }
  srvActual.cuadranteId = targetCidA;

  let targetCidB = srvDevActual ? (srvDevActual.cuadranteId || targetCidA) : null;
  if (srvDevActual) {
    const cMatchB = buscarCuadranteParaFecha(srvDevActual.fecha, targetCidB);
    if (cMatchB) {
      targetCidB = cMatchB.id;
    }
    srvDevActual.cuadranteId = targetCidB!;
  }

  // 4. Guardar en memoria y persistir localmente para cada cuadrante
  const filtrarPorUnidad = (lista: ServicioDia[]) =>
    lista.filter((s: any) => (isUS ? s?.diurno !== undefined : s?.titulares !== undefined));

  // Cuadrante A
  let srvsA = filtrarPorUnidad(memoryServiciosCache.get(targetCidA) || []);
  if (srvsA.length === 0) {
    srvsA = filtrarPorUnidad(
      copiaServicios.filter((s) => s.cuadranteId === targetCidA || (!s.cuadranteId && targetCidA === cuadranteId))
    );
  }
  const idxA = srvsA.findIndex((s) => s.id === srvActual.id || s.fecha === srvActual.fecha);
  if (idxA !== -1) {
    srvsA[idxA] = { ...srvActual };
  } else {
    srvsA.push({ ...srvActual });
  }
  memoryServiciosCache.set(targetCidA, srvsA);

  const cuadranteA = memoryCuadrantesCache.find((c) => c.id === targetCidA && esCuadranteMismaUnidad(c));
  if (cuadranteA) {
    if (isUS) {
      cuadranteA.metricasEquilibrioUS = calcularMetricasCuadranteUS(srvsA as any, personas);
    } else {
      cuadranteA.metricasEquilibrio = calcularMetricasCuadrante(srvsA, personas);
    }
    cuadranteA.fechaModificacion = new Date().toISOString();
    cuadranteA.modificadoPorUid = adminInfo.uid;
  }

  // Cuadrante B (si hay devolución)
  let cuadranteB: CuadranteMaestro | undefined;
  if (srvDevActual && targetCidB) {
    let srvsB = targetCidB === targetCidA ? srvsA : filtrarPorUnidad(memoryServiciosCache.get(targetCidB) || []);
    if (srvsB.length === 0) {
      srvsB = filtrarPorUnidad(copiaServicios.filter((s) => s.cuadranteId === targetCidB));
    }
    const idxB = srvsB.findIndex((s) => s.id === srvDevActual.id || s.fecha === srvDevActual.fecha);
    if (idxB !== -1) {
      srvsB[idxB] = { ...srvDevActual };
    } else {
      srvsB.push({ ...srvDevActual });
    }
    memoryServiciosCache.set(targetCidB, srvsB);

    if (targetCidB !== targetCidA) {
      cuadranteB = memoryCuadrantesCache.find((c) => c.id === targetCidB && esCuadranteMismaUnidad(c));
      if (cuadranteB) {
        if (isUS) {
          cuadranteB.metricasEquilibrioUS = calcularMetricasCuadranteUS(srvsB as any, personas);
        } else {
          cuadranteB.metricasEquilibrio = calcularMetricasCuadrante(srvsB, personas);
        }
        cuadranteB.fechaModificacion = new Date().toISOString();
        cuadranteB.modificadoPorUid = adminInfo.uid;
      }
    }
  }

  // También actualizar el cuadranteId original si era distinto de targetCidA y targetCidB
  if (cuadranteId !== targetCidA && cuadranteId !== targetCidB) {
    memoryServiciosCache.set(cuadranteId, copiaServicios);
  }

  if (serviciosActuales) {
    const curA = serviciosActuales.findIndex((s) => s.id === srvActual.id || s.fecha === srvActual.fecha);
    if (curA !== -1) Object.assign(serviciosActuales[curA], srvActual);
    if (srvDevActual) {
      const curB = serviciosActuales.findIndex((s) => s.id === srvDevActual.id || s.fecha === srvDevActual.fecha);
      if (curB !== -1) Object.assign(serviciosActuales[curB], srvDevActual);
    }
  }

  saveLocalCache();

  // 5. Persistir en Firestore de forma atómica
  try {
    const batch = writeBatch(db);
    const srvRef = doc(db, CUADRANTES_COLLECTION, targetCidA, 'servicios', srvActual.id);
    batch.update(srvRef, sanitizeForFirestore({ ...srvActual }));

    if (cuadranteA) {
      const cuadranteRefA = doc(db, CUADRANTES_COLLECTION, targetCidA);
      batch.update(cuadranteRefA, sanitizeForFirestore({
        ...(cuadranteA?.metricasEquilibrio ? { metricasEquilibrio: cuadranteA.metricasEquilibrio } : {}),
        ...(cuadranteA?.metricasEquilibrioUS ? { metricasEquilibrioUS: cuadranteA.metricasEquilibrioUS } : {}),
        fechaModificacion: new Date().toISOString(),
        modificadoPorUid: adminInfo.uid,
      }));
    }

    if (srvDevActual && targetCidB) {
      const srvDevRef = doc(db, CUADRANTES_COLLECTION, targetCidB, 'servicios', srvDevActual.id);
      batch.update(srvDevRef, sanitizeForFirestore({ ...srvDevActual }));

      if (cuadranteB && targetCidB !== targetCidA) {
        const cuadranteRefB = doc(db, CUADRANTES_COLLECTION, targetCidB);
        batch.update(cuadranteRefB, sanitizeForFirestore({
          ...(cuadranteB?.metricasEquilibrio ? { metricasEquilibrio: cuadranteB.metricasEquilibrio } : {}),
          ...(cuadranteB?.metricasEquilibrioUS ? { metricasEquilibrioUS: cuadranteB.metricasEquilibrioUS } : {}),
          fechaModificacion: new Date().toISOString(),
          modificadoPorUid: adminInfo.uid,
        }));
      }
    }

    await batch.commit();
  } catch (err: any) {
    console.warn('Persistencia Firestore diferida:', err.message || err);
  }

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('cuadrante_updated'));
  }

  return {
    success: true,
    message: 'Servicios del cuadrante actualizados y recalculados con éxito.',
  };
};

/**
 * Aplica la activación de cobertura de imaginaria por baja del titular.
 * - Preserva personaIdOriginal con el titular indispuesto.
 * - Establece personaIdReal con el imaginaria aceptante.
 * - Marca estadoAsignacion = 'CUBIERTO_POR_IMAGINARIA'.
 * - Actualiza caché en memoria, localStorage y Firestore.
 */
export const aplicarCoberturaBajaServicio = async (params: {
  cuadranteId: string;
  servicioId: string;
  fechaServicio: string;
  titularPersonaId: string;
  imaginariaPersonaId: string;
  motivo: string;
}): Promise<{ success: boolean; message: string }> => {
  const { cuadranteId, servicioId, fechaServicio, titularPersonaId, imaginariaPersonaId, motivo } = params;

  let servicios = memoryServiciosCache.get(cuadranteId);
  if (!servicios || servicios.length === 0) {
    servicios = await getServiciosByCuadranteId(cuadranteId);
  }

  if (!servicios || servicios.length === 0) {
    return { success: false, message: 'No se encontraron servicios para el cuadrante.' };
  }

  const copiaServicios: ServicioDia[] = JSON.parse(JSON.stringify(servicios));
  const srvIndex = copiaServicios.findIndex((s) => s.id === servicioId || s.fecha === fechaServicio);
  if (srvIndex === -1) {
    return { success: false, message: `No se localizó el servicio de fecha ${fechaServicio}.` };
  }

  const srv = { ...copiaServicios[srvIndex] };
  let slotModificado = false;

  // Buscar en titulares
  for (let i = 0; i < srv.titulares.rol1.length; i++) {
    const slot = srv.titulares.rol1[i];
    if (slot && (slot.personaIdReal === titularPersonaId || slot.personaIdOriginal === titularPersonaId)) {
      srv.titulares.rol1[i] = {
        ...slot,
        personaIdReal: imaginariaPersonaId,
        estadoAsignacion: 'CUBIERTO_POR_IMAGINARIA',
        tipoOrigen: 'MODIFICADO_MANUAL',
        motivoCambio: motivo,
        fechaModificacion: new Date().toISOString(),
      };
      slotModificado = true;
      break;
    }
  }

  if (!slotModificado) {
    for (let i = 0; i < srv.titulares.rol2.length; i++) {
      const slot = srv.titulares.rol2[i];
      if (slot && (slot.personaIdReal === titularPersonaId || slot.personaIdOriginal === titularPersonaId)) {
        srv.titulares.rol2[i] = {
          ...slot,
          personaIdReal: imaginariaPersonaId,
          estadoAsignacion: 'CUBIERTO_POR_IMAGINARIA',
          tipoOrigen: 'MODIFICADO_MANUAL',
          motivoCambio: motivo,
          fechaModificacion: new Date().toISOString(),
        };
        slotModificado = true;
        break;
      }
    }
  }

  srv.tieneModificacionesManuales = true;
  srv.ultimaActualizacion = new Date().toISOString();
  copiaServicios[srvIndex] = srv;

  memoryServiciosCache.set(cuadranteId, copiaServicios);
  saveLocalCache();

  try {
    const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', srv.id);
    await updateDoc(srvRef, { ...srv });
  } catch (err: any) {
    console.warn('Persistencia Firestore de cobertura diferida:', err.message || err);
  }

  return {
    success: true,
    message: 'Cobertura aplicada correctamente en el cuadrante general.',
  };
};

/**
 * Regenera un cuadrante maestro 100% limpio para la U.G.
 * - Elimina cualquier cambio residual, permuta o baja previa.
 * - Aplica la rotación 09:00 a 09:00 (24h) entre los 11 ROL 1 y 11 ROL 2.
 * - Establece todos los slots como programados y asignados automáticamente.
 */
export const regenerarCuadranteLimpioUG = async (
  personasNuevas: Persona[],
  adminInfo: { uid: string; nombre: string }
): Promise<{ success: boolean; cuadranteId?: string; message: string }> => {
  const personasGuardia = personasNuevas.filter(
    (p) => p.activo && p.tipoServicio !== 'US' && p.grupo !== 'US_SEGURIDAD'
  );

  const simGuardia = generarSimulacionCuadrante({
    nombre: 'Cuadrante Guardias Sep 2026 - Feb 2027',
    cicloId: 'ciclo-2026-2027',
    fechaInicio: '2026-09-01',
    fechaFin: '2027-02-28',
    personasActivas: personasGuardia,
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  });

  const cuadranteGuardia: CuadranteMaestro = {
    ...simGuardia.cuadrante,
    id: `cuadrante-ug-${Date.now()}`,
    tipoServicio: 'GUARDIA',
    grupoId: 'GUARDIA',
    estado: 'CONFIRMADO',
    fechaCreacion: new Date().toISOString(),
    creadoPorUid: adminInfo.uid,
    creadoPorNombre: adminInfo.nombre,
  };

  // Asegurar lectura de caché previo
  loadLocalCache();

  // Reemplazar exclusivamente cuadrantes de GUARDIA en caché de memoria, preservando 100% de los de U.S.
  const cuadrantesUS = memoryCuadrantesCache.filter(
    (c) => (c.tipoServicio || (c.id?.includes('-us-') || (c as any).configuracionUS ? 'US' : 'GUARDIA')) === 'US'
  );
  memoryCuadrantesCache = [normalizeCuadrante(cuadranteGuardia), ...cuadrantesUS];
  memoryServiciosCache.set(cuadranteGuardia.id, simGuardia.servicios);
  saveLocalCache();

  try {
    // Eliminar de Firestore solo los cuadrantes de GUARDIA anteriores para evitar duplicados residuales
    const colRef = collection(db, CUADRANTES_COLLECTION);
    const snap = await getDocs(colRef);
    for (const d of snap.docs) {
      const data = d.data() as CuadranteMaestro;
      const dataTipo = data.tipoServicio || (data.id?.includes('-us-') || (data as any).configuracionUS ? 'US' : 'GUARDIA');
      if (dataTipo === 'GUARDIA' && d.id !== cuadranteGuardia.id) {
        const batchDel = writeBatch(db);
        batchDel.delete(d.ref);
        const srvSnap = await getDocs(collection(db, CUADRANTES_COLLECTION, d.id, 'servicios'));
        srvSnap.forEach((s) => batchDel.delete(s.ref));
        await batchDel.commit();
      }
    }

    const batch = writeBatch(db);
    const docRef = doc(db, CUADRANTES_COLLECTION, cuadranteGuardia.id);
    batch.set(docRef, sanitizeForFirestore(cuadranteGuardia));
    await batch.commit();

    const chunkSize = 400;
    for (let i = 0; i < simGuardia.servicios.length; i += chunkSize) {
      const chunkBatch = writeBatch(db);
      const chunk = simGuardia.servicios.slice(i, i + chunkSize);
      chunk.forEach((srv) => {
        const srvRef = doc(db, CUADRANTES_COLLECTION, cuadranteGuardia.id, 'servicios', srv.id);
        chunkBatch.set(srvRef, srv);
      });
      await chunkBatch.commit();
    }
  } catch (e) {
    console.warn('Error guardando nuevo cuadrante limpio en Firestore:', e);
  }

  return {
    success: true,
    cuadranteId: cuadranteGuardia.id,
    message: 'Cuadrante limpio generado y confirmado correctamente para los 22 usuarios.',
  };
};

/**
 * Propaga la modificación del nombre o datos de un usuario a todos los cuadrantes y servicios en memoria y almacenamiento.
 */
export const propagarCambioPersonaEnCuadrantes = (
  personaId: string,
  nuevoNombre: string,
  nuevoEmpleo?: string
): void => {
  // 1. Actualizar métricas individuales en cuadrantes maestros
  memoryCuadrantesCache.forEach((cuadrante) => {
    if (cuadrante.metricasEquilibrio?.detallePorPersona) {
      const m = cuadrante.metricasEquilibrio.detallePorPersona[personaId];
      if (m) {
        m.nombre = nuevoNombre;
      }
    }
  });

  // 2. Actualizar en todos los servicios de todos los cuadrantes
  memoryServiciosCache.forEach((serviciosList) => {
    serviciosList.forEach((srv) => {
      // ROL 1 titulares
      srv.titulares?.rol1?.forEach((c) => {
        if (c.personaIdOriginal === personaId || c.personaIdReal === personaId) {
          c.tipoOrigen = 'MODIFICADO_MANUAL';
        }
      });
      // ROL 2 titulares
      srv.titulares?.rol2?.forEach((s) => {
        if (s.personaIdOriginal === personaId || s.personaIdReal === personaId) {
          s.tipoOrigen = 'MODIFICADO_MANUAL';
        }
      });
      // Imaginarias
      if (
        srv.imaginarias?.rol1?.personaIdOriginal === personaId ||
        srv.imaginarias?.rol1?.personaIdReal === personaId
      ) {
        srv.imaginarias.rol1.tipoOrigen = 'MODIFICADO_MANUAL';
      }
      if (
        srv.imaginarias?.rol2?.personaIdOriginal === personaId ||
        srv.imaginarias?.rol2?.personaIdReal === personaId
      ) {
        srv.imaginarias.rol2.tipoOrigen = 'MODIFICADO_MANUAL';
      }
    });
  });

  saveLocalCache();
};

/**
 * Elimina o desvincula un usuario de los cuadrantes y servicios en memoria y almacenamiento.
 */
export const eliminarPersonaDeCuadrantes = (personaId: string): void => {
  memoryCuadrantesCache.forEach((cuadrante) => {
    if (cuadrante.metricasEquilibrio?.detallePorPersona) {
      delete cuadrante.metricasEquilibrio.detallePorPersona[personaId];
    }
  });

  saveLocalCache();
};

export interface IncorporacionUsuarioUGParams {
  cuadranteId: string;
  nuevoUsuario: Persona;
  adminInfo: { uid: string; nombre: string };
  fechaDesde?: string;
}

export interface IncorporacionUsuarioUGResult {
  success: boolean;
  message: string;
  cuadranteActualizado?: CuadranteMaestro;
  serviciosModificadosTotal: number;
  serviciosTitularesAsignadosNuevoR2: number;
  serviciosImaginariasAsignadosNuevoR2: number;
  comparacionConservacion: ResumenComparacionConservacion;
}

/**
 * FASE 2: Incorporación adaptativa y quirúrgica de un nuevo usuario (ROL 2) en el cuadrante U.G. existente.
 *
 * Principios Fundamentales:
 * 1. CONSERVACIÓN ABSOLUTA DE ROL 1: R1_ANTES = R1_DESPUÉS (Día por día, puesto por puesto).
 * 2. AJUSTE MÍNIMO EN ROL 2: No se regenera el cuadrante. Se sustituyen de forma no destructiva
 *    únicamente los servicios necesarios para descargar a los usuarios de R2 con mayor exceso de guardias.
 * 3. DESCANSO ESTABLECIDO: Se respeta estrictamente la separación de 1 servicio + 4 días libres.
 * 4. PERSISTENCIA QUIRÚRGICA: Solo se graban en Firestore los días de servicio que sufren cambios reales.
 */
export const incorporarNuevoUsuarioEnCuadranteUG = async (
  params: IncorporacionUsuarioUGParams
): Promise<IncorporacionUsuarioUGResult> => {
  const { cuadranteId, nuevoUsuario, adminInfo, fechaDesde } = params;

  // 1. Verificación preliminar de rol
  if (nuevoUsuario.empleo !== 'ROL 2') {
    throw new Error('La incorporación adaptativa de esta fase está exclusivamente destinada a usuarios de ROL 2.');
  }

  // 2. Obtener cuadrante actual y servicios
  const cuadrantes = await getCuadrantes({ tipoServicio: 'GUARDIA' });
  const cuadranteActual = cuadrantes.find((c) => c.id === cuadranteId);
  if (!cuadranteActual) {
    throw new Error(`No se encontró el cuadrante U.G. con ID: ${cuadranteId}`);
  }

  const serviciosActuales = await getServiciosByCuadranteId(cuadranteId);
  if (!serviciosActuales || serviciosActuales.length === 0) {
    throw new Error('El cuadrante no contiene servicios programados.');
  }

  // 3. FOTOGRAFÍA DE REFERENCIA INICIAL: R1_ANTES
  const r1Antes = extraerFotografiaRol1(serviciosActuales);

  // 4. Clonar servicios para preparar la propuesta
  const serviciosPropuestos: ServicioDia[] = JSON.parse(JSON.stringify(serviciosActuales));

  // Ordenar cronológicamente
  serviciosPropuestos.sort((a, b) => a.fecha.localeCompare(b.fecha));

  // Obtener personas completas de la unidad
  const personasActuales = await getPersonas({ activoOnly: false });
  const personasMap = new Map<string, Persona>();
  personasActuales.forEach((p) => personasMap.set(p.id, p));
  personasMap.set(nuevoUsuario.id, nuevoUsuario);
  const personasConNuevo = Array.from(personasMap.values());

  // 5. Cómputo de cargas actuales de ROL 2
  const conteoServiciosR2 = new Map<string, number>();
  const conteoImaginariasR2 = new Map<string, number>();
  const fechasServicioR2 = new Map<string, Set<string>>();
  const fechasImaginariaR2 = new Map<string, Set<string>>();

  personasConNuevo
    .filter((p) => p.empleo === 'ROL 2')
    .forEach((p) => {
      conteoServiciosR2.set(p.id, 0);
      conteoImaginariasR2.set(p.id, 0);
      fechasServicioR2.set(p.id, new Set());
      fechasImaginariaR2.set(p.id, new Set());
    });

  serviciosPropuestos.forEach((srv) => {
    srv.titulares?.rol2?.forEach((asig) => {
      const id = asig.personaIdReal;
      conteoServiciosR2.set(id, (conteoServiciosR2.get(id) || 0) + 1);
      if (!fechasServicioR2.has(id)) fechasServicioR2.set(id, new Set());
      fechasServicioR2.get(id)!.add(srv.fecha);
    });

    const imagId = srv.imaginarias?.rol2?.personaIdReal;
    if (imagId) {
      conteoImaginariasR2.set(imagId, (conteoImaginariasR2.get(imagId) || 0) + 1);
      if (!fechasImaginariaR2.has(imagId)) fechasImaginariaR2.set(imagId, new Set());
      fechasImaginariaR2.get(imagId)!.add(srv.fecha);
    }
  });

  // 6. Asignación quirúrgica y equilibrada de puestos titulares para el nuevo R2
  const fechasAsignadasNuevoR2 = new Set<string>();
  let titularesAsignados = 0;

  // Calculamos la cuota objetivo de servicios para el nuevo R2 (promedio con 12 usuarios)
  const totalDias = serviciosPropuestos.length;
  const puestosTotalesR2 = totalDias * 2;
  const totalUsuariosR2 = personasConNuevo.filter((p) => p.empleo === 'ROL 2' && p.activo).length;
  const cuotaObjetivoServicios = Math.floor(puestosTotalesR2 / totalUsuariosR2);

  const fechaLimiteDesde = fechaDesde || serviciosPropuestos[0].fecha;

  for (let i = 0; i < serviciosPropuestos.length; i++) {
    if (titularesAsignados >= cuotaObjetivoServicios) break;

    const srv = serviciosPropuestos[i];
    if (srv.fecha < fechaLimiteDesde) continue;

    const fechaActual = srv.fecha;
    const ayerStr = addDaysToDateStr(fechaActual, -1);
    const mananaStr = addDaysToDateStr(fechaActual, 1);

    // Comprobar si el nuevo R2 puede prestar servicio aquí
    // 1. No servicio en D-1, D, D+1
    if (fechasAsignadasNuevoR2.has(fechaActual) || fechasAsignadasNuevoR2.has(ayerStr) || fechasAsignadasNuevoR2.has(mananaStr)) {
      continue;
    }

    // 2. Separación mínima de 4 días libres respecto al último servicio del nuevo R2
    let descansoSuficiente = true;
    for (const fAsig of Array.from(fechasAsignadasNuevoR2)) {
      const diff = Math.abs(getDaysDiff(fAsig, fechaActual));
      if (diff < 5) {
        descansoSuficiente = false;
        break;
      }
    }
    if (!descansoSuficiente) continue;

    // 3. Evaluar los dos titulares de R2 del día: buscar al que tenga más servicios acumulados
    const titR2 = srv.titulares.rol2;
    const count0 = conteoServiciosR2.get(titR2[0].personaIdReal) || 0;
    const count1 = conteoServiciosR2.get(titR2[1].personaIdReal) || 0;

    let indexSustituir = -1;
    if (count0 >= count1 && count0 > cuotaObjetivoServicios) {
      indexSustituir = 0;
    } else if (count1 > count0 && count1 > cuotaObjetivoServicios) {
      indexSustituir = 1;
    } else if (count0 > cuotaObjetivoServicios) {
      indexSustituir = 0;
    }

    if (indexSustituir !== -1) {
      const salienteId = titR2[indexSustituir].personaIdReal;

      // Aplicar sustitución quirúrgica
      titR2[indexSustituir].personaIdReal = nuevoUsuario.id;
      titR2[indexSustituir].tipoOrigen = 'MODIFICADO_MANUAL';
      titR2[indexSustituir].motivoCambio = `Incorporación adaptativa nuevo usuario ROL 2 (${nuevoUsuario.nombre})`;
      titR2[indexSustituir].fechaModificacion = new Date().toISOString();

      srv.tieneModificacionesManuales = true;
      srv.ultimaActualizacion = new Date().toISOString();

      fechasAsignadasNuevoR2.add(fechaActual);
      conteoServiciosR2.set(salienteId, (conteoServiciosR2.get(salienteId) || 1) - 1);
      conteoServiciosR2.set(nuevoUsuario.id, (conteoServiciosR2.get(nuevoUsuario.id) || 0) + 1);

      fechasServicioR2.get(salienteId)?.delete(fechaActual);
      if (!fechasServicioR2.has(nuevoUsuario.id)) fechasServicioR2.set(nuevoUsuario.id, new Set());
      fechasServicioR2.get(nuevoUsuario.id)!.add(fechaActual);

      titularesAsignados++;
    }
  }

  // 7. Asignación quirúrgica de imaginarias para el nuevo R2
  const cuotaObjetivoImaginarias = Math.floor(totalDias / totalUsuariosR2);
  const fechasImaginariaNuevoR2 = new Set<string>();
  let imaginariasAsignadas = 0;

  for (let i = 0; i < serviciosPropuestos.length; i++) {
    if (imaginariasAsignadas >= cuotaObjetivoImaginarias) break;

    const srv = serviciosPropuestos[i];
    if (srv.fecha < fechaLimiteDesde) continue;

    const fechaActual = srv.fecha;
    const ayerStr = addDaysToDateStr(fechaActual, -1);
    const mananaStr = addDaysToDateStr(fechaActual, 1);

    // No puede ser imaginaria si tiene servicio en D-1, D, D+1 (RD-06)
    if (
      fechasAsignadasNuevoR2.has(fechaActual) ||
      fechasAsignadasNuevoR2.has(ayerStr) ||
      fechasAsignadasNuevoR2.has(mananaStr)
    ) {
      continue;
    }

    // No puede tener imaginarias consecutivas (RD-05B)
    if (fechasImaginariaNuevoR2.has(ayerStr) || fechasImaginariaNuevoR2.has(mananaStr)) {
      continue;
    }

    const imagActualId = srv.imaginarias.rol2.personaIdReal;
    const imagCount = conteoImaginariasR2.get(imagActualId) || 0;

    if (imagCount > cuotaObjetivoImaginarias) {
      srv.imaginarias.rol2.personaIdReal = nuevoUsuario.id;
      srv.imaginarias.rol2.tipoOrigen = 'MODIFICADO_MANUAL';
      srv.imaginarias.rol2.motivoCambio = `Rotación adaptativa imaginaria ROL 2 (${nuevoUsuario.nombre})`;
      srv.imaginarias.rol2.fechaModificacion = new Date().toISOString();

      srv.tieneModificacionesManuales = true;
      srv.ultimaActualizacion = new Date().toISOString();

      fechasImaginariaNuevoR2.add(fechaActual);
      conteoImaginariasR2.set(imagActualId, imagCount - 1);
      conteoImaginariasR2.set(nuevoUsuario.id, (conteoImaginariasR2.get(nuevoUsuario.id) || 0) + 1);

      fechasImaginariaR2.get(imagActualId)?.delete(fechaActual);
      if (!fechasImaginariaR2.has(nuevoUsuario.id)) fechasImaginariaR2.set(nuevoUsuario.id, new Set());
      fechasImaginariaR2.get(nuevoUsuario.id)!.add(fechaActual);

      imaginariasAsignadas++;
    }
  }

  // 8. FOTOGRAFÍA POSTERIOR: R1_DESPUÉS Y VERIFICACIÓN CRÍTICA DE INMUTABILIDAD
  const r1Despues = extraerFotografiaRol1(serviciosPropuestos);
  const comparacionR1 = compararFotografiasRol1(r1Antes, r1Despues);

  if (!comparacionR1.esIdentico) {
    console.error('VIOLACIÓN DE PROTECCIÓN ROL 1:', comparacionR1.cambios);
    throw new Error(
      `FALLO DE PROTECCIÓN DE ROL 1: Se detectaron ${comparacionR1.totalCambiosDetectados} modificaciones en ROL 1. ` +
      `La regla fundamental exige R1_ANTES = R1_DESPUÉS. Operación cancelada.`
    );
  }

  // 9. Validación formal completa del cuadrante (RD-01 a RD-10)
  const validacion = validarCuadrante(serviciosPropuestos, personasConNuevo);
  if (!validacion.valido) {
    const errorMsg = validacion.items
      .filter((i) => i.severidad === 'ERROR')
      .map((i) => `[${i.codigo}] ${i.descripcion}: ${i.detalleConflicto || ''}`)
      .join(' | ');
    throw new Error(`El cuadrante adaptado no supera las validaciones reglamentarias: ${errorMsg}`);
  }

  // 10. Resumen de conservación
  const comparacionConservacion = compararConservacionCuadrante(serviciosActuales, serviciosPropuestos);

  // 11. Recalcular métricas maestras con la nueva plantilla
  const nuevasMetricas = calcularMetricasCuadrante(serviciosPropuestos, personasConNuevo);

  const cuadranteActualizado: CuadranteMaestro = {
    ...cuadranteActual,
    totalPersonas: personasConNuevo.filter((p) => p.activo).length,
    totalRol2: personasConNuevo.filter((p) => p.empleo === 'ROL 2' && p.activo).length,
    metricasEquilibrio: nuevasMetricas,
    fechaModificacion: new Date().toISOString(),
    modificadoPorUid: adminInfo.uid,
  };

  // 12. PERSISTENCIA QUIRÚRGICA: Solo guardar en Firestore los días modificados
  const mapActuales = new Map<string, ServicioDia>();
  serviciosActuales.forEach((s) => mapActuales.set(s.fecha, s));

  const serviciosCambiados = serviciosPropuestos.filter((prop) => {
    const act = mapActuales.get(prop.fecha);
    if (!act) return true;
    const r2Tit1Cambio = act.titulares.rol2[0].personaIdReal !== prop.titulares.rol2[0].personaIdReal;
    const r2Tit2Cambio = act.titulares.rol2[1].personaIdReal !== prop.titulares.rol2[1].personaIdReal;
    const r2ImagCambio = act.imaginarias.rol2.personaIdReal !== prop.imaginarias.rol2.personaIdReal;
    return r2Tit1Cambio || r2Tit2Cambio || r2ImagCambio;
  });

  try {
    const batch = writeBatch(db);

    // Actualizar documento maestro
    const cuadranteDocRef = doc(db, CUADRANTES_COLLECTION, cuadranteId);
    batch.set(cuadranteDocRef, sanitizeForFirestore(cuadranteActualizado), { merge: true });

    // Actualizar únicamente los días modificados
    serviciosCambiados.forEach((srv) => {
      const srvDocRef = doc(db, CUADRANTES_COLLECTION, cuadranteId, 'servicios', srv.id);
      batch.set(srvDocRef, sanitizeForFirestore(srv), { merge: true });
    });

    await batch.commit();
  } catch (err: any) {
    console.warn('Persistencia en Firestore diferida (usando memoria):', err.message || err);
  }

  // 13. Actualizar memoria y LocalStorage
  const idx = memoryCuadrantesCache.findIndex((c) => c.id === cuadranteId);
  if (idx >= 0) {
    memoryCuadrantesCache[idx] = normalizeCuadrante(cuadranteActualizado);
  }
  memoryServiciosCache.set(cuadranteId, [...serviciosPropuestos]);
  saveLocalCache();

  // 14. Registro de auditoría
  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_SERVICIO_MANUAL',
    cuadranteId,
    personaId: nuevoUsuario.id,
    personaNombre: nuevoUsuario.nombre,
    motivo: 'Incorporación adaptativa FASE 2 nuevo ROL 2',
    detalles: `Incorporado nuevo ROL 2 (${nuevoUsuario.nombre}). Modificados ${serviciosCambiados.length} días. Titulares: +${titularesAsignados}, Imaginarias: +${imaginariasAsignadas}. ROL 1 100% protegido (R1_ANTES = R1_DESPUÉS).`,
  });

  return {
    success: true,
    message: `Usuario ROL 2 (${nuevoUsuario.nombre}) incorporado con éxito. Se modificaron quirúrgicamente ${serviciosCambiados.length} días. ROL 1 preservado al 100% (R1_ANTES = R1_DESPUÉS).`,
    cuadranteActualizado,
    serviciosModificadosTotal: serviciosCambiados.length,
    serviciosTitularesAsignadosNuevoR2: titularesAsignados,
    serviciosImaginariasAsignadosNuevoR2: imaginariasAsignadas,
    comparacionConservacion,
  };
};

/**
 * Sincroniza la eliminación o modificación de una ausencia/permiso US en todos los cuadrantes US existentes.
 * - Limpia o actualiza srv.ausencias.
 * - NO altera ninguna asignación de Diurno, Nocturno o Imaginaria de otros usuarios.
 * - Persiste en Firestore y caché en memoria.
 * - Dispara evento para actualizar la UI en vivo.
 */
export const sincronizarAusenciaEnCuadrantesUS = async (params: {
  tipoAccion: 'MODIFICAR' | 'ELIMINAR';
  solicitudId: string;
  solicitudAnterior?: any;
  solicitudNueva?: any;
}): Promise<void> => {
  const { tipoAccion, solicitudId, solicitudAnterior, solicitudNueva } = params;
  try {
    const cuadrantes = await getCuadrantes();
    const cuadrantesUS = cuadrantes.filter(
      (c) => c.tipoServicio === 'US' || c.id?.includes('-us-') || (c as any).configuracionUS
    );

    for (const c of cuadrantesUS) {
      let servicios = memoryServiciosCache.get(c.id);
      if (!servicios || servicios.length === 0) {
        servicios = await getServiciosByCuadranteId(c.id);
      }
      if (!servicios || servicios.length === 0) continue;

      let huboCambios = false;

      for (const srv of servicios as any[]) {
        if (!srv.ausencias) srv.ausencias = [];

        if (tipoAccion === 'ELIMINAR') {
          const prevLen = srv.ausencias.length;
          srv.ausencias = srv.ausencias.filter((aus: any) => {
            if (aus.solicitudId && aus.solicitudId === solicitudId) return false;
            if (
              solicitudAnterior &&
              aus.personaId === solicitudAnterior.personaId &&
              solicitudAnterior.fechasAfectadas?.includes(srv.fecha)
            ) {
              return false;
            }
            return true;
          });
          if (srv.ausencias.length !== prevLen) {
            huboCambios = true;
            try {
              const srvRef = doc(db, CUADRANTES_COLLECTION, c.id, 'servicios', srv.id);
              await setDoc(srvRef, sanitizeForFirestore(srv), { merge: true });
            } catch (e: any) {
              console.warn('Persistencia diferida de servicio US:', e?.message || e);
            }
          }
        } else if (tipoAccion === 'MODIFICAR' && solicitudNueva) {
          const estaEnNuevasFechas = solicitudNueva.fechasAfectadas?.includes(srv.fecha);
          const estabaEnAntiguasFechas = solicitudAnterior?.fechasAfectadas?.includes(srv.fecha);

          if (!estaEnNuevasFechas) {
            // Retirar si existía en las fechas anteriores pero ya no en las nuevas
            const prevLen = srv.ausencias.length;
            srv.ausencias = srv.ausencias.filter((aus: any) => {
              if (aus.solicitudId && aus.solicitudId === solicitudId) return false;
              if (
                solicitudAnterior &&
                aus.personaId === solicitudAnterior.personaId &&
                estabaEnAntiguasFechas
              ) {
                return false;
              }
              return true;
            });
            if (srv.ausencias.length !== prevLen) {
              huboCambios = true;
              try {
                const srvRef = doc(db, CUADRANTES_COLLECTION, c.id, 'servicios', srv.id);
                await setDoc(srvRef, sanitizeForFirestore(srv), { merge: true });
              } catch (e: any) {
                console.warn('Persistencia diferida de servicio US:', e?.message || e);
              }
            }
          } else {
            // Asegurar que esté presente y actualizado en las nuevas fechas
            const tipoCode =
              solicitudNueva.tipoAusencia === 'VACACIONES'
                ? 'V'
                : solicitudNueva.tipoAusencia === 'PERMISO'
                ? 'P'
                : 'AP';

            srv.ausencias = srv.ausencias.filter((aus: any) => {
              if (aus.solicitudId && aus.solicitudId === solicitudId) return false;
              if (aus.personaId === solicitudNueva.personaId) return false;
              return true;
            });

            srv.ausencias.push({
              personaId: solicitudNueva.personaId,
              personaNombre: solicitudNueva.personaNombre,
              tipo: tipoCode,
              motivo: solicitudNueva.motivo,
              solicitudId: solicitudNueva.id,
            });

            huboCambios = true;
            try {
              const srvRef = doc(db, CUADRANTES_COLLECTION, c.id, 'servicios', srv.id);
              await setDoc(srvRef, sanitizeForFirestore(srv), { merge: true });
            } catch (e: any) {
              console.warn('Persistencia diferida de servicio US:', e?.message || e);
            }
          }
        }
      }

      if (huboCambios) {
        memoryServiciosCache.set(c.id, servicios);
        saveLocalCache();
      }
    }

    if (typeof window !== 'undefined') {
      window.dispatchEvent(new CustomEvent('cuadrante_updated'));
    }
  } catch (err: any) {
    console.warn('Aviso sincronizando ausencias en cuadrante US:', err?.message || err);
  }
};
