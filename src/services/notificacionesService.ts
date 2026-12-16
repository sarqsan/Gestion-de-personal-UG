import {
  collection,
  doc,
  getDocs,
  setDoc,
  query,
  orderBy,
  where,
  arrayUnion,
  writeBatch,
  onSnapshot,
  limit,
} from 'firebase/firestore';
import { db } from '../firebase/config';
import { Notificacion, TipoNotificacion, Empleo, TipoServicio } from '../types';
import { enviarPushParaNotificacion } from './pushNotificationService';
import { registrarDispositivoFCM } from './fcmTokenService';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import {
  readScopedTimestamp,
  writeScopedTimestamp,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const NOTIFICACIONES_COLLECTION = 'notificaciones';
const NOTIFICACIONES_STORAGE_KEY = 'notificaciones_cache_v3';
const NOTIF_TS_CACHE_KEY = 'notifs_ts';
const NOTIF_CACHE_TTL_MS = 5 * 60 * 1000;

const INITIAL_NOTIFICATIONS: Notificacion[] = [
  {
    id: 'notif-bienvenida',
    tipo: 'AVISO_IMPORTANTE',
    titulo: 'Bienvenido al Sistema Operativo',
    mensaje: 'Cuadrantes de 24h (U.G.) y 12h (U.S.), gestión de imaginarias, cambios y coberturas activos.',
    fechaCreacion: '2026-01-01T09:00:00.000Z',
    leida: false,
    leidoPor: [],
    esParaTodos: true,
    tipoServicio: 'GUARDIA',
  },
];

// Caché en memoria para entorno de desarrollo / fallback sin conexión
let memoryNotificacionesCache: Notificacion[] = [...INITIAL_NOTIFICATIONS];
let lastNotifFetchTs = 0;
let inflightNotifPromise: Promise<void> | null = null;

export const clearNotificacionesCache = () => {
  memoryNotificacionesCache = [...INITIAL_NOTIFICATIONS];
  lastNotifFetchTs = 0;
  inflightNotifPromise = null;
  clearScopedCache(NOTIF_TS_CACHE_KEY);
  if (typeof window !== 'undefined' && typeof localStorage !== 'undefined') {
    try {
      localStorage.removeItem(NOTIFICACIONES_STORAGE_KEY);
    } catch {
      // Ignore storage errors
    }
  }
};

const notifyLocalListeners = () => {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('notificaciones_updated'));
  }
};

const loadNotifStorage = () => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const raw = localStorage.getItem(NOTIFICACIONES_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        memoryNotificacionesCache = parsed;
      }
    }
  } catch (e) {
    console.warn('Error cargando notificaciones de localStorage:', e);
  }
};

const saveNotifStorage = (notify: boolean = true) => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    localStorage.setItem(NOTIFICACIONES_STORAGE_KEY, JSON.stringify(memoryNotificacionesCache));
  } catch (e) {
    console.warn('Error guardando notificaciones en localStorage:', e);
  }
  if (notify) {
    notifyLocalListeners();
  }
};

loadNotifStorage();

/**
 * Crea y envía una notificación en el sistema
 */
export const crearNotificacion = async (params: {
  tipo: TipoNotificacion;
  titulo: string;
  mensaje: string;
  destinatarioPersonaId?: string;
  destinatarioUid?: string;
  destinatarioEmpleo?: Empleo;
  esParaAdmin?: boolean;
  esParaTodos?: boolean;
  linkTab?: string;
  referenciaId?: string;
  cuadranteId?: string;
  servicioId?: string;
  tipoServicio?: TipoServicio;
}): Promise<Notificacion> => {
  const notifId = `notif-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const notificacion: Notificacion = {
    id: notifId,
    tipo: params.tipo,
    titulo: params.titulo,
    mensaje: params.mensaje,
    destinatarioPersonaId: params.destinatarioPersonaId,
    destinatarioUid: params.destinatarioUid,
    destinatarioEmpleo: params.destinatarioEmpleo,
    esParaAdmin: params.esParaAdmin || false,
    esParaTodos: params.esParaTodos || false,
    fechaCreacion: new Date().toISOString(),
    leida: false,
    leidoPor: [],
    linkTab: params.linkTab,
    referenciaId: params.referenciaId,
    cuadranteId: params.cuadranteId,
    servicioId: params.servicioId,
    tipoServicio: params.tipoServicio || 'GUARDIA',
  };

  // Guardar en memoria y persistencia local sin sobreescritura
  const idx = memoryNotificacionesCache.findIndex((n) => n.id === notifId);
  if (idx >= 0) {
    memoryNotificacionesCache[idx] = notificacion;
  } else {
    memoryNotificacionesCache.unshift(notificacion);
  }
  saveNotifStorage();

  // Persistir en Firestore directamente
  try {
    const docRef = doc(db, NOTIFICACIONES_COLLECTION, notifId);
    await setDoc(docRef, sanitizeForFirestore(notificacion));
  } catch (err: any) {
    console.warn('Persistencia de notificación en Firestore diferida:', err.message || err);
  }

  // Despacho de notificación Push FCM móvil/web de forma completamente aislada y asíncrona
  // (Sin alterar en absoluto el flujo ni el retorno de crearNotificacion)
  enviarPushParaNotificacion({
    notificacion,
    destinatarioPersonaId: params.destinatarioPersonaId,
    destinatarioUid: params.destinatarioUid,
    esParaAdmin: params.esParaAdmin,
    esParaTodos: params.esParaTodos,
  }).catch((err) => {
    console.warn('[Push Dispatcher] Notificación push diferida sin bloqueo:', err);
  });

  return notificacion;
};

/**
 * Obtiene las notificaciones que corresponden a un usuario o administrador
 */
export const getNotificaciones = async (
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false,
  forceRefresh: boolean = false
): Promise<Notificacion[]> => {
  loadNotifStorage();

  const scopedTs = readScopedTimestamp(NOTIF_TS_CACHE_KEY, uid || undefined);
  const effectiveLastTs = Math.max(lastNotifFetchTs, scopedTs);
  const shouldFetch =
    forceRefresh || Date.now() - effectiveLastTs >= NOTIF_CACHE_TTL_MS || effectiveLastTs === 0;

  if (shouldFetch) {
    if (!inflightNotifPromise) {
      inflightNotifPromise = (async () => {
        try {
          const colRef = collection(db, NOTIFICACIONES_COLLECTION);
          const firestoreNotifs: Notificacion[] = [];
          let fetchSucceeded = false;

          if (isAdmin) {
            const q = query(colRef, orderBy('fechaCreacion', 'desc'), limit(150));
            const snapshot = await getDocs(q);
            fetchSucceeded = true;

            if (snapshot.empty) {
              if (memoryNotificacionesCache.length === 0) {
                for (const initNotif of INITIAL_NOTIFICATIONS) {
                  try {
                    await setDoc(doc(db, NOTIFICACIONES_COLLECTION, initNotif.id), initNotif);
                  } catch {
                    // Ignore
                  }
                }
              }
            } else {
              snapshot.forEach((docSnap) => {
                const item = docSnap.data() as Notificacion;
                firestoreNotifs.push(item);
              });
            }
          } else {
            const queriesToRun: Promise<any>[] = [];
            const fetchByNotifFieldDesc = async (field: 'destinatarioPersonaId' | 'destinatarioUid', value: string) => {
              try {
                return await getDocs(
                  query(colRef, where(field, '==', value), orderBy('fechaCreacion', 'desc'), limit(30))
                );
              } catch (qErr: any) {
                if (qErr?.code === 'failed-precondition') {
                  return await getDocs(query(colRef, where(field, '==', value), limit(200)));
                }
                throw qErr;
              }
            };
            if (personaId) {
              queriesToRun.push(fetchByNotifFieldDesc('destinatarioPersonaId', personaId));
            }
            if (uid) {
              queriesToRun.push(fetchByNotifFieldDesc('destinatarioUid', uid));
            }
            if (queriesToRun.length > 0) {
              const results = await Promise.allSettled(queriesToRun);
              const byId = new Map<string, Notificacion>();
              let anySuccess = false;
              let lastErr: any = null;
              results.forEach((res) => {
                if (res.status === 'fulfilled') {
                  anySuccess = true;
                  res.value.forEach((docSnap: any) => {
                    const item = docSnap.data() as Notificacion;
                    if (item?.id) byId.set(item.id, item);
                  });
                } else {
                  lastErr = res.reason;
                }
              });
              if (!anySuccess && lastErr) throw lastErr;
              fetchSucceeded = anySuccess;
              firestoreNotifs.push(...byId.values());
            }
          }

          if (firestoreNotifs.length > 0) {
            const mergedMap = new Map<string, Notificacion>();
            memoryNotificacionesCache.forEach((n) => {
              if (n && n.id) mergedMap.set(n.id, n);
            });
            firestoreNotifs.forEach((n) => {
              if (n && n.id) {
                const localItem = mergedMap.get(n.id);
                const combinedLeidoPor = Array.from(
                  new Set([...(localItem?.leidoPor || []), ...(n.leidoPor || [])])
                );
                const estaLeidaLocal = !!localItem?.leida;
                const estaLeidaRemoto = !!n.leida;
                mergedMap.set(n.id, {
                  ...n,
                  leida: estaLeidaLocal || estaLeidaRemoto,
                  leidoPor: combinedLeidoPor,
                  fechaLeida: localItem?.fechaLeida || n.fechaLeida,
                });
              }
            });

            memoryNotificacionesCache = Array.from(mergedMap.values()).sort(
              (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
            );
            saveNotifStorage(false);
          }

          if (fetchSucceeded) {
            lastNotifFetchTs = Date.now();
            writeScopedTimestamp(NOTIF_TS_CACHE_KEY, lastNotifFetchTs, uid || undefined);
          }
        } catch (err: any) {
          if (err?.code === 'resource-exhausted') {
            console.warn('Cuota temporal alcanzada leyendo notificaciones:', err.message);
          } else {
            console.warn('Lectura de notificaciones de Firestore diferida (usando memoria):', err.message || err);
          }
        } finally {
          inflightNotifPromise = null;
        }
      })();
    }
    await inflightNotifPromise;
  }

  // Identificadores posibles del usuario actual
  const userKeys: string[] = [];
  if (uid) userKeys.push(uid);
  if (personaId) {
    userKeys.push(personaId);
    userKeys.push(`user-${personaId}`);
  }
  if (isAdmin) {
    userKeys.push('ADMIN_GLOBAL');
    if (uid) userKeys.push(`admin-${uid}`);
  }

  // Filtrar y mapear estado de lectura específico para este usuario
  return memoryNotificacionesCache
    .filter((item) => {
      // 1. Notificaciones expresamente dirigidas a este usuario por su personaId o UID
      if (personaId && item.destinatarioPersonaId === personaId) return true;
      if (uid && item.destinatarioUid === uid) return true;

      // 2. Notificaciones globales para toda la plantilla
      if (item.esParaTodos) return true;

      // 3. Si el usuario actual es Administrador:
      if (isAdmin) {
        // Recibe notificaciones dirigidas al rol de administración o que requieran gestión administrativa
        if (item.esParaAdmin) return true;
        // Si no tiene destinatario específico de persona ni UID, es un aviso global/sistema para el Administrador
        if (!item.destinatarioPersonaId && !item.destinatarioUid) return true;
        // NUNCA recibir notificaciones personales privadas dirigidas a otros usuarios
        return false;
      }

      return false;
    })
    .map((item) => {
      const leidoPorArr = Array.isArray(item.leidoPor) ? item.leidoPor : [];
      
      // Comprobar si este usuario específico ha leído la notificación
      const leidaPorEsteUsuario = userKeys.some((k) => leidoPorArr.includes(k));

      // Si es una notificación 1-a-1 dirigida exclusivamente a este usuario
      const esDirigidaAUsuario =
        (personaId && item.destinatarioPersonaId === personaId) ||
        (uid && item.destinatarioUid === uid);

      const estaLeida = leidaPorEsteUsuario || (esDirigidaAUsuario && item.leida && leidoPorArr.length > 0);

      return {
        ...item,
        leida: !!estaLeida,
      };
    })
    .sort((a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime());
};

/**
 * Suscripción en tiempo real a las notificaciones para sincronización instantánea entre dispositivos
 */
export const subscribeNotificaciones = (
  callback: (notificaciones: Notificacion[]) => void,
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false
): (() => void) => {
  const processAndEmit = (firestoreNotifs: Notificacion[]) => {
    const mergedMap = new Map<string, Notificacion>();
    memoryNotificacionesCache.forEach((n) => {
      if (n && n.id) mergedMap.set(n.id, n);
    });
    firestoreNotifs.forEach((n) => {
      if (n && n.id) {
        const localItem = mergedMap.get(n.id);
        const combinedLeidoPor = Array.from(
          new Set([...(localItem?.leidoPor || []), ...(n.leidoPor || [])])
        );
        const estaLeidaLocal = !!localItem?.leida;
        const estaLeidaRemoto = !!n.leida;
        mergedMap.set(n.id, {
          ...n,
          leida: estaLeidaLocal || estaLeidaRemoto,
          leidoPor: combinedLeidoPor,
          fechaLeida: localItem?.fechaLeida || n.fechaLeida,
        });
      }
    });

    memoryNotificacionesCache = Array.from(mergedMap.values()).sort(
      (a, b) => new Date(b.fechaCreacion || 0).getTime() - new Date(a.fechaCreacion || 0).getTime()
    );
    saveNotifStorage(false);

    const userKeys: string[] = [];
    if (uid) userKeys.push(uid);
    if (personaId) {
      userKeys.push(personaId);
      userKeys.push(`user-${personaId}`);
    }
    if (isAdmin) {
      userKeys.push('ADMIN_GLOBAL');
      if (uid) userKeys.push(`admin-${uid}`);
    }

    const resultado = memoryNotificacionesCache
      .filter((item) => {
        if (personaId && item.destinatarioPersonaId === personaId) return true;
        if (uid && item.destinatarioUid === uid) return true;
        if (item.esParaTodos) return true;

        if (isAdmin) {
          if (item.esParaAdmin) return true;
          if (!item.destinatarioPersonaId && !item.destinatarioUid) return true;
          return false;
        }

        return false;
      })
      .map((item) => {
        const leidoPorArr = Array.isArray(item.leidoPor) ? item.leidoPor : [];
        const leidaPorEsteUsuario = userKeys.some((k) => leidoPorArr.includes(k));
        const esDirigidaAUsuario =
          (personaId && item.destinatarioPersonaId === personaId) ||
          (uid && item.destinatarioUid === uid);
        const estaLeida = leidaPorEsteUsuario || (esDirigidaAUsuario && item.leida && leidoPorArr.length > 0);

        return {
          ...item,
          leida: !!estaLeida,
        };
      })
      .sort((a, b) => new Date(b.fechaCreacion).getTime() - new Date(a.fechaCreacion).getTime());

    callback(resultado);
  };

  try {
    const colRef = collection(db, NOTIFICACIONES_COLLECTION);
    const unsubs: Array<() => void> = [];
    let isDisposed = false;

    const attach = (q: ReturnType<typeof query>, fallbackQuery?: ReturnType<typeof query>) => {
      let fallbackAttached = false;
      const unsub = onSnapshot(
        q,
        (snapshot) => {
          const firestoreNotifs: Notificacion[] = [];
          snapshot.forEach((docSnap) => {
            firestoreNotifs.push(docSnap.data() as Notificacion);
          });
          lastNotifFetchTs = Date.now();
          writeScopedTimestamp(NOTIF_TS_CACHE_KEY, lastNotifFetchTs, uid || undefined);
          processAndEmit(firestoreNotifs);
        },
        (err) => {
          if (!isDisposed && fallbackQuery && !fallbackAttached && err?.code === 'failed-precondition') {
            fallbackAttached = true;
            attach(fallbackQuery);
            return;
          }
          console.warn('Listener de notificaciones en tiempo real diferido:', err.message || err);
        }
      );
      unsubs.push(unsub);
    };

    loadNotifStorage();
    processAndEmit([]);

    const handleLocalNotifEvent = () => {
      processAndEmit([]);
    };
    if (typeof window !== 'undefined') {
      window.addEventListener('notificaciones_updated', handleLocalNotifEvent);
    }

    if (isAdmin) {
      attach(query(colRef, orderBy('fechaCreacion', 'desc'), limit(150)));
    } else {
      if (personaId) {
        attach(
          query(colRef, where('destinatarioPersonaId', '==', personaId), orderBy('fechaCreacion', 'desc'), limit(30)),
          query(colRef, where('destinatarioPersonaId', '==', personaId), limit(200))
        );
      }
      if (uid) {
        attach(
          query(colRef, where('destinatarioUid', '==', uid), orderBy('fechaCreacion', 'desc'), limit(30)),
          query(colRef, where('destinatarioUid', '==', uid), limit(200))
        );
      }
    }

    return () => {
      isDisposed = true;
      unsubs.forEach((fn) => fn());
      if (typeof window !== 'undefined') {
        window.removeEventListener('notificaciones_updated', handleLocalNotifEvent);
      }
    };
  } catch (err: any) {
    console.warn('Error configurando listener de notificaciones:', err.message || err);
    return () => {};
  }
};

/**
 * Marca una notificación como leída para un usuario o en general
 */
export const marcarNotificacionLeida = async (
  notificacionId: string,
  userIdentifier?: string | null
): Promise<void> => {
  const item = memoryNotificacionesCache.find((n) => n.id === notificacionId);
  const now = new Date().toISOString();
  const readerKey = userIdentifier || 'unknown-user';

  if (item) {
    if (!item.leidoPor) item.leidoPor = [];
    if (!item.leidoPor.includes(readerKey)) {
      item.leidoPor.push(readerKey);
    }
    // Solo marcar globalmente como leída si es un mensaje privado 1 a 1
    if (item.destinatarioPersonaId || item.destinatarioUid) {
      item.leida = true;
      item.fechaLeida = now;
    }
    saveNotifStorage();
  }

  try {
    const docRef = doc(db, NOTIFICACIONES_COLLECTION, notificacionId);
    const updatePayload: any = {
      titulo: item?.titulo || 'Notificación',
      mensaje: item?.mensaje || '',
      leidoPor: arrayUnion(readerKey),
    };
    if (item?.destinatarioPersonaId || item?.destinatarioUid) {
      updatePayload.leida = true;
      updatePayload.fechaLeida = now;
    }
    await setDoc(docRef, updatePayload, { merge: true });
  } catch (err: any) {
    console.warn('Actualización de notificación en Firestore diferida:', err.message || err);
  }
};

/**
 * Marca todas las notificaciones relevantes como leídas para este usuario
 */
export const marcarTodasNotificacionesLeidas = async (
  personaId?: string | null,
  uid?: string | null,
  isAdmin: boolean = false
): Promise<void> => {
  const items = await getNotificaciones(personaId, uid, isAdmin);
  const now = new Date().toISOString();
  const readerKey = uid || (personaId ? `user-${personaId}` : isAdmin ? 'ADMIN_GLOBAL' : 'user');
  const userKeys: string[] = [readerKey];
  if (uid && !userKeys.includes(uid)) userKeys.push(uid);
  if (personaId) {
    if (!userKeys.includes(`user-${personaId}`)) userKeys.push(`user-${personaId}`);
    if (!userKeys.includes(personaId)) userKeys.push(personaId);
  }
  if (isAdmin && !userKeys.includes('ADMIN_GLOBAL')) userKeys.push('ADMIN_GLOBAL');

  items.forEach((n) => {
    n.leida = true;
    n.fechaLeida = now;
    const cacheItem = memoryNotificacionesCache.find((ci) => ci.id === n.id);
    if (cacheItem) {
      if (!cacheItem.leidoPor) cacheItem.leidoPor = [];
      userKeys.forEach((k) => {
        if (!cacheItem.leidoPor.includes(k)) {
          cacheItem.leidoPor.push(k);
        }
      });
      if (
        cacheItem.destinatarioPersonaId ||
        cacheItem.destinatarioUid ||
        (isAdmin && cacheItem.esParaAdmin)
      ) {
        cacheItem.leida = true;
        cacheItem.fechaLeida = now;
      }
    }
  });
  saveNotifStorage();

  try {
    const BATCH_SIZE = 400;
    for (let i = 0; i < items.length; i += BATCH_SIZE) {
      const chunk = items.slice(i, i + BATCH_SIZE);
      const batch = writeBatch(db);
      chunk.forEach((n) => {
        const ref = doc(db, NOTIFICACIONES_COLLECTION, n.id);
        const updateData: any = {
          titulo: n.titulo || 'Notificación',
          mensaje: n.mensaje || '',
          leidoPor: arrayUnion(...userKeys),
        };
        if (
          n.destinatarioPersonaId ||
          n.destinatarioUid ||
          (isAdmin && n.esParaAdmin)
        ) {
          updateData.leida = true;
          updateData.fechaLeida = now;
        }
        batch.set(ref, updateData, { merge: true });
      });
      await batch.commit();
    }
  } catch (err: any) {
    console.warn('Batch marcar todas leídas en Firestore diferido:', err.message || err);
  }
};

/**
 * Registra el token FCM para notificaciones Push
 * Delega en fcmTokenService para soportar múltiples dispositivos y revocación por usuario
 */
export const registrarTokenFCM = async (uid: string, token: string): Promise<boolean> => {
  return registrarDispositivoFCM(uid, token);
};
