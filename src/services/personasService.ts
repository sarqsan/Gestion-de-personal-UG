import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  query,
  where,
  orderBy,
  writeBatch,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { Persona, Cuenta, StatsPersonal, Empleo, Grupo, TipoServicio } from '../types';
import { registrarAuditLog } from './auditService';
import { normalizeEmpleo } from '../utils/validators';
import { getApellidoUG, maskNombreUsuario } from '../utils/ugNomenclatura';
import {
  actualizarNombreCuentaPorPersonaId,
  eliminarCuentaPorPersonaId,
  asegurarCuentasParaPersonas,
} from './cuentasService';
import { propagarCambioPersonaEnCuadrantes, eliminarPersonaDeCuadrantes } from './cuadranteService';
import {
  readScopedCache,
  writeScopedCache,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const PERSONAS_COLLECTION = 'personas';
const DIRECTORIO_OPERATIVO_COLLECTION = 'directorio_operativo';
const CACHE_TTL_MS = 4 * 60 * 60 * 1000;
const PERSONAS_ADMIN_CACHE_KEY = 'personas_admin';
const DIRECTORIO_CACHE_PREFIX = 'directorio_';
const PERSONA_BY_ID_CACHE_PREFIX = 'persona_';

let memoryPersonasCache: Persona[] | null = null;
let lastPersonasFetchTs = 0;
let inflightPersonasPromise: Promise<Persona[]> | null = null;

let memoryDirectorioCache: Map<string, { data: Persona[]; ts: number }> = new Map();
let inflightDirectorioPromises: Map<string, Promise<Persona[]>> = new Map();
let memoryPersonaByIdCache: Map<string, { data: Persona; ts: number }> = new Map();

export const clearPersonasCache = () => {
  memoryPersonasCache = null;
  lastPersonasFetchTs = 0;
  inflightPersonasPromise = null;
  memoryDirectorioCache.clear();
  inflightDirectorioPromises.clear();
  memoryPersonaByIdCache.clear();
  clearScopedCache(PERSONAS_ADMIN_CACHE_KEY);
  clearScopedCache(DIRECTORIO_CACHE_PREFIX);
  clearScopedCache(PERSONA_BY_ID_CACHE_PREFIX);
  if (typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem('app_cached_personas');
      localStorage.removeItem('app_cached_directorio');
    } catch {
      // Ignore storage errors
    }
  }
};

export const guardarPersonasMemoriaYLocal = (nuevasPersonas: Persona[], isAdminContext: boolean = true) => {
  const current = memoryPersonasCache || [];
  const map = new Map<string, Persona>();
  current.forEach((p) => {
    if (p && p.id) map.set(p.id, p);
  });
  nuevasPersonas.forEach((p) => {
    if (p && p.id) map.set(p.id, p);
  });
  memoryPersonasCache = Array.from(map.values()).map((p) => ({
    ...p,
    nombre: getApellidoUG(p.nombre),
    empleo: normalizeEmpleo(p.empleo) || 'ROL 2',
    grupo: p.grupo || (p.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
    tipoServicio: p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
  }));
  lastPersonasFetchTs = Date.now();
  if (isAdminContext && memoryPersonasCache.length > 0) {
    writeScopedCache(PERSONAS_ADMIN_CACHE_KEY, memoryPersonasCache);
  }
};

export const setMemoryPersonasCache = (personas: Persona[]) => {
  guardarPersonasMemoriaYLocal(personas, true);
};

export const getSandboxPersonas = (): Persona[] => {
  if (!memoryPersonasCache) {
    memoryPersonasCache = [];
  }
  return memoryPersonasCache;
};

export const sanitizePersonaForUser = (
  persona: Persona,
  currentPersonaId?: string | null,
  isAdmin: boolean = false
): Persona => {
  if (isAdmin || (currentPersonaId && persona.id === currentPersonaId)) {
    return { ...persona };
  }

  return {
    id: persona.id,
    nombre: maskNombreUsuario(persona.nombre, {
      isAdmin: false,
      ownPersonaId: currentPersonaId,
      targetPersonaId: persona.id,
    }),
    empleo: persona.empleo,
    grupo: persona.grupo,
    tipoServicio: persona.tipoServicio || (persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
    telefono: '',
    activo: persona.activo,
    ordenRotacion: persona.ordenRotacion,
    cicloId: persona.cicloId,
    notas: '',
    fechaCreacion: persona.fechaCreacion,
    fechaActualizacion: persona.fechaActualizacion,
  };
};

/**
 * Sincroniza el directorio operativo mínimo en Firestore (solo nombres enmascarados ABC***,
 * sin teléfonos, notas ni datos personales sensibles) para que los usuarios ordinarios
 * nunca descarguen PII de terceros.
 */
export const syncDirectorioOperativo = async (personasList: Persona[]): Promise<void> => {
  if (!personasList || personasList.length === 0) return;
  try {
    const BATCH_SIZE = 350;
    for (let i = 0; i < personasList.length; i += BATCH_SIZE) {
      const chunk = personasList.slice(i, i + BATCH_SIZE);
      const batch = writeBatch(db);
      chunk.forEach((p) => {
        const tipoServicio: TipoServicio =
          p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
        const grupo: Grupo = p.grupo || (tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.');
        const maskedNombre = maskNombreUsuario(p.nombre, { isAdmin: false });
        const docRef = doc(db, DIRECTORIO_OPERATIVO_COLLECTION, p.id);
        batch.set(
          docRef,
          {
            id: p.id,
            nombre: maskedNombre,
            empleo: p.empleo,
            grupo,
            tipoServicio,
            activo: p.activo !== false,
            ordenRotacion: p.ordenRotacion ?? 9999,
            cicloId: p.cicloId || '',
            fechaActualizacion: p.fechaActualizacion || new Date().toISOString(),
          },
          { merge: true }
        );
      });
      await batch.commit();
    }
  } catch (error) {
    console.warn('Sincronización de directorio operativo diferida:', error);
  }
};

export const getPersonasPublicas = async (
  currentPersonaId?: string | null,
  isAdmin: boolean = false,
  tipoServicio?: TipoServicio,
  forceRefresh: boolean = false
): Promise<Persona[]> => {
  if (isAdmin) {
    const todas = await getPersonas({ activoOnly: true, tipoServicio, forceRefresh });
    return todas.map((p) => sanitizePersonaForUser(p, currentPersonaId, true));
  }

  const scopeKey = tipoServicio || 'ALL';
  const cached = !forceRefresh ? memoryDirectorioCache.get(scopeKey) : undefined;
  const scopedCachedDir =
    !forceRefresh && (!cached || Date.now() - cached.ts >= CACHE_TTL_MS || cached.data.length === 0)
      ? readScopedCache<Persona[]>(`${DIRECTORIO_CACHE_PREFIX}${scopeKey}`, CACHE_TTL_MS)
      : null;
  let directorio: Persona[] = [];

  if (!forceRefresh && cached && Date.now() - cached.ts < CACHE_TTL_MS && cached.data.length > 0) {
    directorio = cached.data;
  } else if (!forceRefresh && scopedCachedDir && scopedCachedDir.length > 0) {
    directorio = scopedCachedDir;
    memoryDirectorioCache.set(scopeKey, { data: scopedCachedDir, ts: Date.now() });
  } else if (!forceRefresh && inflightDirectorioPromises.has(scopeKey)) {
    directorio = await inflightDirectorioPromises.get(scopeKey)!;
  } else {
    const fetchPromise = (async () => {
      try {
        const colRef = collection(db, DIRECTORIO_OPERATIVO_COLLECTION);
        const q = tipoServicio
          ? query(colRef, where('tipoServicio', '==', tipoServicio))
          : query(colRef);
        const snapshot = await getDocs(q);
        const list: Persona[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as any;
          if (data.activo === false) return;
          list.push({
            id: docSnap.id,
            nombre: maskNombreUsuario(data.nombre, {
              isAdmin: false,
              ownPersonaId: currentPersonaId,
              targetPersonaId: docSnap.id,
            }),
            empleo: normalizeEmpleo(data.empleo) || 'ROL 2',
            grupo: data.grupo || (data.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
            tipoServicio: data.tipoServicio || (data.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
            telefono: '',
            activo: data.activo !== false,
            ordenRotacion: data.ordenRotacion ?? 9999,
            cicloId: data.cicloId || '',
            notas: '',
            fechaCreacion: data.fechaCreacion || '',
            fechaActualizacion: data.fechaActualizacion || '',
          });
        });

        memoryDirectorioCache.set(scopeKey, { data: list, ts: Date.now() });
        if (list.length > 0) {
          writeScopedCache(`${DIRECTORIO_CACHE_PREFIX}${scopeKey}`, list);
        }
        return list;
      } catch (err: any) {
        const staleDir = readScopedCache<Persona[]>(
          `${DIRECTORIO_CACHE_PREFIX}${scopeKey}`,
          Number.MAX_SAFE_INTEGER
        );
        if (staleDir && staleDir.length > 0) {
          return staleDir;
        }
        if (cached?.data && cached.data.length > 0) {
          return cached.data;
        }
        if (err?.code === 'resource-exhausted') {
          throw new Error(
            'Límite temporal de lecturas alcanzado en la base de datos. Inténtalo de nuevo en unos instantes.'
          );
        }
        console.warn('Error leyendo directorio operativo:', err?.message || err);
        return [];
      } finally {
        inflightDirectorioPromises.delete(scopeKey);
      }
    })();

    inflightDirectorioPromises.set(scopeKey, fetchPromise);
    directorio = await fetchPromise;
  }

  // Asegurar que la propia ficha completa (sin enmascarar) esté incluida en la lista
  let ownPersona: Persona | null = null;
  if (currentPersonaId) {
    ownPersona = await getPersonaById(currentPersonaId);
  }

  const byId = new Map<string, Persona>();
  directorio.forEach((p) => {
    byId.set(p.id, sanitizePersonaForUser(p, currentPersonaId, false));
  });
  if (ownPersona && ownPersona.activo !== false) {
    if (!tipoServicio || (ownPersona.tipoServicio || (ownPersona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === tipoServicio) {
      byId.set(ownPersona.id, sanitizePersonaForUser(ownPersona, currentPersonaId, false));
    }
  }

  return Array.from(byId.values()).sort((a, b) => {
    const ordA = a.ordenRotacion !== undefined && a.ordenRotacion !== null ? a.ordenRotacion : 9999;
    const ordB = b.ordenRotacion !== undefined && b.ordenRotacion !== null ? b.ordenRotacion : 9999;
    if (ordA !== ordB) return ordA - ordB;
    return a.nombre.localeCompare(b.nombre);
  });
};

export const getPersonas = async (options?: {
  activoOnly?: boolean;
  cicloId?: string;
  tipoServicio?: TipoServicio;
  forceRefresh?: boolean;
}): Promise<Persona[]> => {
  const filterAndSort = (list: Persona[]) => {
    let resultado = [...list];
    if (options?.tipoServicio) {
      resultado = resultado.filter(
        (p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === options.tipoServicio
      );
    }
    if (options?.activoOnly) {
      resultado = resultado.filter((p) => p.activo);
    }
    if (options?.cicloId) {
      resultado = resultado.filter((p) => p.cicloId === options.cicloId);
    }
    return resultado.sort((a, b) => {
      const ordA = a.ordenRotacion !== undefined && a.ordenRotacion !== null ? a.ordenRotacion : 9999;
      const ordB = b.ordenRotacion !== undefined && b.ordenRotacion !== null ? b.ordenRotacion : 9999;
      if (ordA !== ordB) return ordA - ordB;
      return a.nombre.localeCompare(b.nombre);
    });
  };

  if (
    !options?.forceRefresh &&
    memoryPersonasCache &&
    memoryPersonasCache.length > 0 &&
    Date.now() - lastPersonasFetchTs < CACHE_TTL_MS
  ) {
    return filterAndSort(memoryPersonasCache);
  }

  if (!options?.forceRefresh) {
    const scopedPersonas = readScopedCache<Persona[]>(PERSONAS_ADMIN_CACHE_KEY, CACHE_TTL_MS);
    if (scopedPersonas && scopedPersonas.length > 0) {
      memoryPersonasCache = scopedPersonas;
      lastPersonasFetchTs = Date.now();
      return filterAndSort(memoryPersonasCache);
    }
  }

  if (inflightPersonasPromise && !options?.forceRefresh) {
    const all = await inflightPersonasPromise;
    return filterAndSort(all);
  }

  const fetchAll = (async (): Promise<Persona[]> => {
    try {
      const colRef = collection(db, PERSONAS_COLLECTION);
      const q = query(colRef, orderBy('fechaCreacion', 'desc'));
      const snapshot = await getDocs(q);
      if (!snapshot.empty) {
        const personas: Persona[] = [];
        snapshot.forEach((docSnap) => {
          const data = docSnap.data() as Omit<Persona, 'id'>;
          const personaItem: Persona = {
            id: docSnap.id,
            ...data,
            grupo: data.grupo || (data.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
            tipoServicio: data.tipoServicio || (data.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
          };
          personas.push(personaItem);
        });

        guardarPersonasMemoriaYLocal(personas, true);
        return personas;
      }
      return [];
    } catch (error: any) {
      if (error?.code === 'resource-exhausted') {
        console.warn('Cuota temporal alcanzada leyendo personas:', error.message);
      } else {
        console.warn('Lectura Firestore diferida (usando memoria):', error.message || error);
      }
      const sandbox = getSandboxPersonas();
      if (sandbox.length > 0) return sandbox;
      const staleAdminPersonas = readScopedCache<Persona[]>(
        PERSONAS_ADMIN_CACHE_KEY,
        Number.MAX_SAFE_INTEGER
      );
      if (staleAdminPersonas && staleAdminPersonas.length > 0) {
        return staleAdminPersonas;
      }
      return [];
    } finally {
      inflightPersonasPromise = null;
    }
  })();

  inflightPersonasPromise = fetchAll;
  const personas = await fetchAll;
  return filterAndSort(personas);
};

export const getPersonaById = async (
  id: string,
  forceRefresh: boolean = false
): Promise<Persona | null> => {
  if (!id) return null;

  if (!forceRefresh) {
    if (
      memoryPersonasCache &&
      memoryPersonasCache.length > 0 &&
      Date.now() - lastPersonasFetchTs < CACHE_TTL_MS
    ) {
      const hit = memoryPersonasCache.find((p) => p.id === id);
      if (hit) return hit;
    }

    const memHit = memoryPersonaByIdCache.get(id);
    if (memHit && Date.now() - memHit.ts < CACHE_TTL_MS) {
      return memHit.data;
    }

    const scopedHit = readScopedCache<Persona>(`${PERSONA_BY_ID_CACHE_PREFIX}${id}`, CACHE_TTL_MS);
    if (scopedHit) {
      memoryPersonaByIdCache.set(id, { data: scopedHit, ts: Date.now() });
      return scopedHit;
    }
  }

  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const data = docSnap.data() as Omit<Persona, 'id'>;
      const persona: Persona = {
        id: docSnap.id,
        ...data,
        grupo: data.grupo || (data.tipoServicio === 'US' ? 'US_SEGURIDAD' : 'U.G.'),
        tipoServicio: data.tipoServicio || (data.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
      };
      memoryPersonaByIdCache.set(id, { data: persona, ts: Date.now() });
      writeScopedCache(`${PERSONA_BY_ID_CACHE_PREFIX}${id}`, persona);
      return persona;
    }
  } catch (error) {
    console.warn('Error leyendo persona de Firestore:', error);
  }

  const local = getSandboxPersonas();
  return local.find((p) => p.id === id) || null;
};

export const crearPersona = async (
  datos: {
    nombre: string;
    empleo: Empleo;
    grupo: Grupo;
    telefono?: string;
    activo?: boolean;
    cicloId?: string;
    notas?: string;
  },
  adminInfo: { uid: string; nombre: string }
): Promise<Persona> => {
  const personaRef = doc(collection(db, PERSONAS_COLLECTION));
  const now = new Date().toISOString();

  const esUS = datos.grupo === 'US_SEGURIDAD' || (datos as any).tipoServicio === 'US';
  const nuevaPersona: Persona = {
    id: personaRef.id,
    nombre: datos.nombre.trim(),
    empleo: datos.empleo,
    grupo: datos.grupo || (esUS ? 'US_SEGURIDAD' : 'U.G.'),
    tipoServicio: esUS ? 'US' : 'GUARDIA',
    telefono: (datos.telefono || '').trim(),
    activo: datos.activo !== undefined ? datos.activo : true,
    cicloId: datos.cicloId || (esUS ? 'Ciclo U.S. 2026' : 'Ciclo Actual 2026'),
    notas: datos.notas || '',
    fechaCreacion: now,
    fechaActualizacion: now,
  };

  try {
    await setDoc(personaRef, nuevaPersona);
    await syncDirectorioOperativo([nuevaPersona]);
  } catch (error) {
    console.warn('Error guardando persona en Firestore:', error);
  }

  const local = getSandboxPersonas();
  local.unshift(nuevaPersona);
  guardarPersonasMemoriaYLocal(local, true);
  memoryPersonaByIdCache.set(nuevaPersona.id, { data: nuevaPersona, ts: Date.now() });
  writeScopedCache(`${PERSONA_BY_ID_CACHE_PREFIX}${nuevaPersona.id}`, nuevaPersona);
  memoryDirectorioCache.clear();
  clearScopedCache(DIRECTORIO_CACHE_PREFIX);

  try {
    await asegurarCuentasParaPersonas([nuevaPersona], false);
  } catch (err) {
    console.warn('Error asegurando cuenta para nueva persona:', err);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CREAR_PERSONA',
    personaId: nuevaPersona.id,
    personaNombre: nuevaPersona.nombre,
    detalles: `Alta manual de persona: ${nuevaPersona.nombre} (${nuevaPersona.empleo} - ${nuevaPersona.grupo})`,
  });

  return nuevaPersona;
};

export const actualizarPersona = async (
  id: string,
  datos: Partial<Omit<Persona, 'id' | 'fechaCreacion'>>,
  adminInfo: { uid: string; nombre: string }
): Promise<Persona | null> => {
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  const anterior = index >= 0 ? local[index] : await getPersonaById(id);

  const now = new Date().toISOString();
  const updates: any = {
    ...datos,
    fechaActualizacion: now,
  };
  if (datos.nombre !== undefined) updates.nombre = datos.nombre.trim();

  const personaActualizada: Persona = {
    ...(anterior || ({} as Persona)),
    ...updates,
    id,
  };

  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    await setDoc(docRef, updates, { merge: true });
    await syncDirectorioOperativo([personaActualizada]);
  } catch (error) {
    console.warn('Error actualizando persona en Firestore:', error);
  }

  if (index >= 0) {
    local[index] = personaActualizada;
    guardarPersonasMemoriaYLocal(local, true);
  }
  memoryPersonaByIdCache.set(id, { data: personaActualizada, ts: Date.now() });
  writeScopedCache(`${PERSONA_BY_ID_CACHE_PREFIX}${id}`, personaActualizada);
  memoryDirectorioCache.clear();
  clearScopedCache(DIRECTORIO_CACHE_PREFIX);

  const cambios: { campo: string; anterior: any; nuevo: any }[] = [];
  if (anterior) {
    Object.keys(datos).forEach((key) => {
      const k = key as keyof typeof datos;
      if ((anterior as any)[k] !== (datos as any)[k]) {
        cambios.push({
          campo: key,
          anterior: (anterior as any)[k],
          nuevo: (datos as any)[k],
        });
      }
    });
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: id,
    personaNombre: personaActualizada.nombre || 'Persona',
    detalles: `Modificación de datos de ficha para ${personaActualizada.nombre}${
      anterior && anterior.nombre !== personaActualizada.nombre
        ? ` (Renombrado de ${anterior.nombre} a ${personaActualizada.nombre})`
        : ''
    }`,
    cambios,
  });

  if (datos.nombre && anterior && anterior.nombre !== personaActualizada.nombre) {
    try {
      await actualizarNombreCuentaPorPersonaId(id, personaActualizada.nombre, adminInfo);
      propagarCambioPersonaEnCuadrantes(id, personaActualizada.nombre, personaActualizada.empleo);
    } catch (err) {
      console.warn('Error propagando cambio de nombre globalmente:', err);
    }
  }

  return personaActualizada;
};

export const eliminarPersona = async (
  id: string,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  const personaEliminada = index >= 0 ? local[index] : await getPersonaById(id);
  if (!personaEliminada) return false;

  if (index >= 0) {
    local.splice(index, 1);
    guardarPersonasMemoriaYLocal(local, true);
  }
  memoryPersonaByIdCache.delete(id);
  clearScopedCache(`${PERSONA_BY_ID_CACHE_PREFIX}${id}`);
  memoryDirectorioCache.clear();
  clearScopedCache(DIRECTORIO_CACHE_PREFIX);

  try {
    await deleteDoc(doc(db, PERSONAS_COLLECTION, id));
    await setDoc(
      doc(db, DIRECTORIO_OPERATIVO_COLLECTION, id),
      { activo: false, fechaActualizacion: new Date().toISOString() },
      { merge: true }
    );
  } catch (error) {
    console.warn('Error eliminando persona en Firestore:', error);
  }

  try {
    await eliminarCuentaPorPersonaId(id, adminInfo);
  } catch (err) {
    console.warn('Error eliminando cuenta vinculada:', err);
  }

  try {
    eliminarPersonaDeCuadrantes(id);
  } catch (err) {
    console.warn('Error limpiando persona en cuadrantes:', err);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_PERSONA',
    personaId: id,
    personaNombre: personaEliminada.nombre,
    detalles: `Baja y eliminación completa de la ficha de ${personaEliminada.nombre} (${personaEliminada.empleo}) y su cuenta asociada`,
  });

  return true;
};

export const toggleEstadoPersona = async (
  id: string,
  nuevoEstado: boolean,
  adminInfo: { uid: string; nombre: string },
  motivo?: string
): Promise<boolean> => {
  const local = getSandboxPersonas();
  const index = local.findIndex((p) => p.id === id);
  const anterior = index >= 0 ? local[index] : await getPersonaById(id);
  if (!anterior) return false;

  const now = new Date().toISOString();
  const actualizada: Persona = {
    ...anterior,
    activo: nuevoEstado,
    fechaActualizacion: now,
  };
  if (index >= 0) {
    local[index] = actualizada;
    guardarPersonasMemoriaYLocal(local, true);
  }
  memoryPersonaByIdCache.set(id, { data: actualizada, ts: Date.now() });
  writeScopedCache(`${PERSONA_BY_ID_CACHE_PREFIX}${id}`, actualizada);
  memoryDirectorioCache.clear();
  clearScopedCache(DIRECTORIO_CACHE_PREFIX);

  try {
    const docRef = doc(db, PERSONAS_COLLECTION, id);
    await setDoc(
      docRef,
      {
        activo: nuevoEstado,
        fechaActualizacion: now,
      },
      { merge: true }
    );
    await syncDirectorioOperativo([actualizada]);
  } catch (error) {
    console.warn('Error actualizando estado en Firestore:', error);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: nuevoEstado ? 'ACTIVAR_PERSONA' : 'DESACTIVAR_PERSONA',
    personaId: id,
    personaNombre: anterior.nombre,
    detalles: nuevoEstado
      ? `Persona ${anterior.nombre} reactivada como activa en el grupo`
      : `Persona ${anterior.nombre} marcada como inactiva (conservada en histórico)${
          motivo ? ` - Motivo: ${motivo}` : ''
        }`,
    cambios: [{ campo: 'activo', anterior: anterior.activo, nuevo: nuevoEstado }],
  });

  return true;
};

export const calcularStats = (personas: Persona[], cuentas: Cuenta[]): StatsPersonal => {
  const totalPersonal = personas.length;
  const personasActivas = personas.filter((p) => p.activo);
  const personalActivo = personasActivas.length;
  const personalInactivo = totalPersonal - personalActivo;

  const rol1Activos = personasActivas.filter((p) => p.empleo === 'ROL 1').length;
  const rol2Activos = personasActivas.filter((p) => p.empleo === 'ROL 2').length;

  const cuentasActivas = cuentas.filter((c) => c.activo).length;
  const cuentasDesactivadas = cuentas.filter((c) => !c.activo).length;
  const totalCuentas = cuentas.length;

  const personasConCuenta = new Set(
    cuentas.filter((c) => c.personaId && c.activo).map((c) => c.personaId)
  );
  const cuentasPendientes = personasActivas.filter((p) => !personasConCuenta.has(p.id)).length;

  return {
    totalPersonal,
    personalActivo,
    personalInactivo,
    rol1Activos,
    rol2Activos,
    cuentasActivas,
    cuentasPendientes,
    cuentasDesactivadas,
    totalCuentas,
  };
};
