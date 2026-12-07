import {
  collection,
  doc,
  getDocs,
  getDoc,
  setDoc,
  deleteDoc,
  query,
  where,
  writeBatch,
} from 'firebase/firestore';
import {
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updatePassword,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  GoogleAuthProvider,
  signOut as fbSignOut,
} from 'firebase/auth';
import {
  auth,
  db,
  FIREBASE_RUNTIME_ENV,
  WRITE_BLOCKED_ERROR_MESSAGE,
} from '../firebase/config';
import { Cuenta, EstadoAcceso, Persona, RolUsuario, TipoServicio } from '../types';
import { registrarAuditLog } from './auditService';
import { normalizarApellidoParaLogin, getRolSuffixParaLogin } from '../utils/credencialesHelper';
import { getApellidoUG } from '../utils/ugNomenclatura';
import { hashPassword } from '../utils/cryptoHelper';

const CUENTAS_COLLECTION = 'cuentas';
const AUTH_LINKS_COLLECTION = 'auth_links';
const CUENTA_LOCKS_COLLECTION = 'cuenta_auth_locks';
const CACHE_TTL_MS = 45 * 1000;

export const OWNER_ADMIN_EMAIL = 'sarqsan2@gmail.com';

export const sanitizeCuentaForFirestore = (cuenta: Partial<Cuenta>): Record<string, any> => {
  const c: Record<string, any> = { ...cuenta };
  delete c.password;
  return c;
};

let memoryCuentasCache: Cuenta[] | null = null;
let lastCuentasFetchTs = 0;
let inflightCuentasPromise: Promise<Cuenta[]> | null = null;

export const clearCuentasCache = () => {
  memoryCuentasCache = null;
  lastCuentasFetchTs = 0;
  inflightCuentasPromise = null;
};

export const buildUsuarioPortalCredentials = (nombre: string, empleo: string) => {
  const cleanApellido = normalizarApellidoParaLogin(nombre);
  const rolSuffix = getRolSuffixParaLogin(empleo);
  return {
    username: `${cleanApellido}${rolSuffix}`,
    email: `${cleanApellido}.${rolSuffix}@portal.es`,
  };
};

const parseUsuarioLoginIdentifier = (
  identificador: string
): { candidateEmail: string; defaultUsername: string | null } | null => {
  const raw = (identificador || '').trim().toLowerCase();
  if (!raw) return null;

  if (raw.includes('@')) {
    const localPart = raw.split('@')[0] || '';
    const normLocal = localPart
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .replace(/[^a-z0-9]/g, '');
    return {
      candidateEmail: raw,
      defaultUsername: normLocal || null,
    };
  }

  const norm = raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');

  const match = norm.match(/^([a-z0-9]+?)(rol1|rol2)$/);
  if (!match) {
    return null;
  }

  const apellido = match[1];
  const rolSuffix = match[2];
  return {
    candidateEmail: `${apellido}.${rolSuffix}@portal.es`,
    defaultUsername: `${apellido}${rolSuffix}`,
  };
};

const normalizarTextoComparacion = (value: string): string =>
  (value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');

/**
 * Obtiene todas las cuentas (exclusivo para ADMIN en Firestore Rules).
 */
export const getCuentas = async (forceRefresh: boolean = false): Promise<Cuenta[]> => {
  if (
    !forceRefresh &&
    memoryCuentasCache &&
    memoryCuentasCache.length > 0 &&
    Date.now() - lastCuentasFetchTs < CACHE_TTL_MS
  ) {
    return memoryCuentasCache;
  }

  if (inflightCuentasPromise && !forceRefresh) {
    return inflightCuentasPromise;
  }

  const fetchAll = (async (): Promise<Cuenta[]> => {
    try {
      const snapshot = await getDocs(collection(db, CUENTAS_COLLECTION));
      const cuentas: Cuenta[] = [];
      snapshot.forEach((docSnap) => {
        cuentas.push({ id: docSnap.id, ...(docSnap.data() as Omit<Cuenta, 'id'>) });
      });
      memoryCuentasCache = cuentas;
      lastCuentasFetchTs = Date.now();
      return cuentas;
    } catch (error: any) {
      if (error?.code === 'resource-exhausted') {
        throw new Error(
          'Límite temporal de lecturas alcanzado en la base de datos. Inténtalo en unos segundos.'
        );
      }
      console.error('Error leyendo cuentas de Firestore:', error?.message || error);
      if (memoryCuentasCache && memoryCuentasCache.length > 0) {
        return memoryCuentasCache;
      }
      throw error;
    } finally {
      inflightCuentasPromise = null;
    }
  })();

  inflightCuentasPromise = fetchAll;
  return fetchAll;
};

/**
 * Resuelve el uid de cuenta asociado a un Firebase Auth UID (directo o vía /auth_links/{fbUid}).
 */
export const resolveCuentaUidFromFirebaseUid = async (firebaseUid: string): Promise<string> => {
  if (!firebaseUid) return '';
  try {
    const linkSnap = await getDoc(doc(db, AUTH_LINKS_COLLECTION, firebaseUid));
    if (linkSnap.exists()) {
      const data = linkSnap.data() as any;
      if (data?.cuentaUid && typeof data.cuentaUid === 'string') {
        return data.cuentaUid;
      }
    }
  } catch {
    // Fallback to direct uid
  }
  return firebaseUid;
};

/**
 * Obtiene una cuenta específica por su UID de cuenta (o resuelve enlace si corresponde).
 */
export const getCuentaByUid = async (uid: string): Promise<Cuenta | null> => {
  if (!uid) return null;
  try {
    const docRef = doc(db, CUENTAS_COLLECTION, uid);
    const docSnap = await getDoc(docRef);
    if (docSnap.exists()) {
      const cuenta = { id: docSnap.id, ...(docSnap.data() as Omit<Cuenta, 'id'>) };
      if (memoryCuentasCache) {
        const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
        if (idx >= 0) memoryCuentasCache[idx] = cuenta;
        else memoryCuentasCache.push(cuenta);
      }
      return cuenta;
    }

    const linkedUid = await resolveCuentaUidFromFirebaseUid(uid);
    if (linkedUid && linkedUid !== uid) {
      const linkedSnap = await getDoc(doc(db, CUENTAS_COLLECTION, linkedUid));
      if (linkedSnap.exists()) {
        return { id: linkedSnap.id, ...(linkedSnap.data() as Omit<Cuenta, 'id'>) };
      }
    }

    return null;
  } catch (error) {
    console.warn('Error leyendo cuenta de Firestore por UID:', error);
    if (memoryCuentasCache) {
      return memoryCuentasCache.find((c) => c.uid === uid || c.id === uid) || null;
    }
    return null;
  }
};

export const getCuentaByPersonaId = async (personaId: string): Promise<Cuenta | null> => {
  if (!personaId) return null;
  try {
    const q = query(collection(db, CUENTAS_COLLECTION), where('personaId', '==', personaId));
    const snapshot = await getDocs(q);
    if (!snapshot.empty) {
      const first = snapshot.docs[0];
      return { id: first.id, ...(first.data() as Omit<Cuenta, 'id'>) };
    }
    return null;
  } catch (error) {
    console.warn('Error buscando cuenta por personaId en Firestore:', error);
    if (memoryCuentasCache) {
      return memoryCuentasCache.find((c) => c.personaId === personaId) || null;
    }
    return null;
  }
};

const claimAuthLinkAtomically = async (
  firebaseUid: string,
  cuentaUid: string,
  authEmail: string
): Promise<boolean> => {
  const lockRef = doc(db, CUENTA_LOCKS_COLLECTION, cuentaUid);
  const existingLock = await getDoc(lockRef);
  if (existingLock.exists()) {
    const lockData = existingLock.data() as any;
    if (lockData?.firebaseUid === firebaseUid) {
      return true;
    }
    return false;
  }

  const now = new Date().toISOString();
  const batch = writeBatch(db);
  batch.set(doc(db, AUTH_LINKS_COLLECTION, firebaseUid), {
    firebaseUid,
    cuentaUid,
    email: authEmail.toLowerCase(),
    createdAt: now,
  });
  batch.set(lockRef, {
    cuentaUid,
    firebaseUid,
    email: authEmail.toLowerCase(),
    lockedAt: now,
  });
  await batch.commit();
  return true;
};

const findMatchingUsuarioCuenta = async (candidateEmail: string): Promise<Cuenta | null> => {
  const q = query(
    collection(db, CUENTAS_COLLECTION),
    where('email', '==', candidateEmail.toLowerCase()),
    where('rol', '==', 'USUARIO'),
    where('activo', '==', true)
  );
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const first = snap.docs[0];
  return { id: first.id, ...(first.data() as Omit<Cuenta, 'id'>) };
};

const findMatchingActiveCuentaByEmail = async (candidateEmail: string): Promise<Cuenta | null> => {
  const q = query(
    collection(db, CUENTAS_COLLECTION),
    where('email', '==', candidateEmail.toLowerCase()),
    where('activo', '==', true)
  );
  const snap = await getDocs(q);
  if (snap.empty) return null;
  const first = snap.docs[0];
  return { id: first.id, ...(first.data() as Omit<Cuenta, 'id'>) };
};

/**
 * Autentica mediante Firebase Authentication real:
 * - Si el usuario ya completó el primer acceso, inicia sesión con `signInWithEmailAndPassword`.
 * - En primer acceso (`usuario+rol` en usuario y contraseña), crea la identidad Firebase Auth
 *   y vincula atómicamente `/auth_links/{fbUid}` + `/cuenta_auth_locks/{cuentaUid}` siempre que
 *   exista una cuenta `USUARIO` activa en Firestore y no esté bloqueada.
 * - Si no existe una cuenta autorizada, elimina la identidad recién creada y cierra sesión.
 */
export const autenticarUsuarioPorCredenciales = async (
  identificador: string,
  pass: string
): Promise<{ success: boolean; cuenta?: Cuenta; error?: string }> => {
  const parsed = parseUsuarioLoginIdentifier(identificador);
  const cleanPass = (pass || '').trim();

  if (!parsed || !cleanPass) {
    return {
      success: false,
      error: 'Introduce tu usuario y rol en minúsculas (ej: sanchezrol1) y tu contraseña.',
    };
  }

  const { candidateEmail, defaultUsername } = parsed;
  const normPass = normalizarTextoComparacion(cleanPass);

  // 1. Intentar inicio de sesión estándar en Firebase Auth
  try {
    const cred = await signInWithEmailAndPassword(auth, candidateEmail, cleanPass);
    const fbUid = cred.user.uid;

    // Verificar primero si es la cuenta del administrador propietario
    if (cred.user.email?.toLowerCase() === OWNER_ADMIN_EMAIL && cred.user.emailVerified) {
      const adminCuenta = await getCuentaByUid(fbUid);
      if (adminCuenta && adminCuenta.activo) {
        return { success: true, cuenta: adminCuenta };
      }
    }

    let cuenta = await getCuentaByUid(fbUid);
    if (!cuenta) {
      cuenta = await findMatchingActiveCuentaByEmail(candidateEmail);
      if (cuenta && cuenta.rol === 'USUARIO') {
        const claimed = await claimAuthLinkAtomically(fbUid, cuenta.uid, candidateEmail);
        if (!claimed) {
          await fbSignOut(auth);
          return {
            success: false,
            error: 'Esta cuenta ya está vinculada a otro acceso. Contacta con el administrador.',
          };
        }
      }
    }

    if (!cuenta || !cuenta.activo) {
      await fbSignOut(auth);
      return {
        success: false,
        error: 'Cuenta no encontrada o desactivada por el administrador.',
      };
    }

    return { success: true, cuenta };
  } catch (signInErr: any) {
    const code = signInErr?.code || '';
    if (
      code !== 'auth/user-not-found' &&
      code !== 'auth/invalid-credential' &&
      code !== 'auth/wrong-password'
    ) {
      if (code === 'auth/too-many-requests') {
        return {
          success: false,
          error: 'Demasiados intentos fallidos. Espera unos minutos antes de volver a intentarlo.',
        };
      }
      return {
        success: false,
        error: 'No se pudo verificar el acceso. Comprueba tus datos e inténtalo de nuevo.',
      };
    }
  }

  // 2. Primer acceso: solo si usuario y contraseña coinciden con el patrón inicial usuario+rol
  if (!defaultUsername || normPass !== defaultUsername) {
    return {
      success: false,
      error:
        'Usuario o contraseña incorrectos. Si es tu primer acceso, introduce usuario+rol (ej: sanchezrol1) en ambos campos.',
    };
  }

  if (cleanPass.length < 6) {
    return {
      success: false,
      error:
        'La clave inicial debe tener al menos 6 caracteres. Contacta con el administrador si tu usuario es más corto.',
    };
  }

  try {
    const cred = await createUserWithEmailAndPassword(auth, candidateEmail, cleanPass);
    const fbUid = cred.user.uid;

    try {
      const cuenta = await findMatchingUsuarioCuenta(candidateEmail);
      if (!cuenta) {
        await cred.user.delete().catch(() => {});
        await fbSignOut(auth);
        return {
          success: false,
          error: 'No existe ninguna cuenta activa asociada a ese usuario+rol.',
        };
      }

      if (cuenta.requiereCambioCredenciales === false) {
        await cred.user.delete().catch(() => {});
        await fbSignOut(auth);
        return {
          success: false,
          error:
            'Esta cuenta ya completó su activación. Inicia sesión con tu contraseña personal o solicita un restablecimiento al administrador.',
        };
      }

      const claimed = await claimAuthLinkAtomically(fbUid, cuenta.uid, candidateEmail);
      if (!claimed) {
        await cred.user.delete().catch(() => {});
        await fbSignOut(auth);
        return {
          success: false,
          error:
            'Esta cuenta ya fue activada previamente. Inicia sesión con tu contraseña personal.',
        };
      }

      return { success: true, cuenta };
    } catch (claimErr: any) {
      await cred.user.delete().catch(() => {});
      await fbSignOut(auth);
      return {
        success: false,
        error: claimErr?.message || 'Error al activar el primer acceso de la cuenta.',
      };
    }
  } catch (createErr: any) {
    if (createErr?.code === 'auth/email-already-in-use') {
      return {
        success: false,
        error:
          'Contraseña incorrecta. Esta cuenta ya tiene una clave personal configurada; solicita al administrador un restablecimiento si no la recuerdas.',
      };
    }
    return {
      success: false,
      error: createErr?.message || 'Error al iniciar sesión.',
    };
  }
};

/**
 * Actualiza únicamente la contraseña en Firebase Auth tras el primer acceso
 * y marca `requiereCambioCredenciales: false` en Firestore.
 * No permite cambiar username ni campos de perfil a usuarios ordinarios.
 */
export const actualizarCredencialesUsuario = async (
  uid: string,
  _nuevoUsername: string,
  nuevaPassword: string,
  currentPassword?: string
): Promise<boolean> => {
  const passTrim = (nuevaPassword || '').trim();
  if (passTrim.length < 6) {
    throw new Error('La nueva contraseña debe tener al menos 6 caracteres.');
  }

  const cuentaExistente = await getCuentaByUid(uid);
  const currentUser = auth.currentUser;
  if (!cuentaExistente && !currentUser) return false;

  const userDefault = (cuentaExistente?.username || '').trim().toLowerCase();
  if (userDefault && passTrim.toLowerCase() === userDefault) {
    throw new Error('La nueva contraseña debe ser distinta a tu identificador inicial.');
  }

  if (currentUser) {
    try {
      await updatePassword(currentUser, passTrim);
    } catch (err: any) {
      if (err?.code === 'auth/requires-recent-login') {
        const providers = (currentUser.providerData || []).map((p) => p.providerId);
        if (currentPassword && currentPassword.trim() && currentUser.email) {
          const cred = EmailAuthProvider.credential(currentUser.email, currentPassword.trim());
          await reauthenticateWithCredential(currentUser, cred);
          await updatePassword(currentUser, passTrim);
        } else if (providers.includes('google.com') && !currentPassword) {
          await reauthenticateWithPopup(currentUser, new GoogleAuthProvider());
          await updatePassword(currentUser, passTrim);
        } else {
          throw err;
        }
      } else {
        throw err;
      }
    }
  }

  const now = new Date().toISOString();
  const targetCuentaUid = cuentaExistente?.uid || uid;
  const docRef = doc(db, CUENTAS_COLLECTION, targetCuentaUid);
  try {
    await setDoc(
      docRef,
      {
        requiereCambioCredenciales: false,
        ultimoAcceso: now,
      },
      { merge: true }
    );
  } catch (fsErr: any) {
    if (
      FIREBASE_RUNTIME_ENV.blockWrites &&
      fsErr?.message?.includes(WRITE_BLOCKED_ERROR_MESSAGE)
    ) {
      console.warn('Actualización de metadatos Firestore omitida en vista previa (Firebase Auth actualizado).');
    } else {
      throw fsErr;
    }
  }

  if (memoryCuentasCache && cuentaExistente) {
    const idx = memoryCuentasCache.findIndex(
      (c) => c.uid === cuentaExistente.uid || c.id === cuentaExistente.uid
    );
    if (idx >= 0) {
      memoryCuentasCache[idx] = {
        ...memoryCuentasCache[idx],
        requiereCambioCredenciales: false,
        ultimoAcceso: now,
      };
    }
  }

  return true;
};

/**
 * Crea una nueva cuenta en Firestore (uso exclusivo de ADMIN).
 */
export const crearCuenta = async (
  datos: {
    uid: string;
    personaId: string | null;
    email: string;
    username?: string;
    nombre: string;
    rol: RolUsuario;
    activo?: boolean;
    password?: string;
    tipoServicio?: TipoServicio;
  },
  adminInfo: { uid: string; nombre: string }
): Promise<Cuenta> => {
  const docRef = doc(db, CUENTAS_COLLECTION, datos.uid);
  const now = new Date().toISOString();

  let pHash: string | undefined;
  let pSalt: string | undefined;
  if (datos.password && datos.password.trim()) {
    const res = await hashPassword(datos.password.trim());
    pHash = res.hash;
    pSalt = res.salt;
  }

  const nuevaCuenta: Cuenta = {
    id: datos.uid,
    uid: datos.uid,
    personaId: datos.personaId,
    username: datos.username ? datos.username.trim().toLowerCase() : undefined,
    email: datos.email.toLowerCase().trim(),
    nombre: datos.nombre.trim(),
    rol: datos.rol,
    tipoServicio: datos.tipoServicio || 'GUARDIA',
    requiereCambioCredenciales: datos.rol === 'ADMIN' ? false : true,
    passwordHash: pHash,
    passwordSalt: pSalt,
    activo: datos.activo !== undefined ? datos.activo : true,
    fechaCreacion: now,
    ultimoAcceso: now,
  };

  await setDoc(docRef, sanitizeCuentaForFirestore(nuevaCuenta));

  if (memoryCuentasCache) {
    const existingIdx = memoryCuentasCache.findIndex((c) => c.uid === datos.uid);
    if (existingIdx >= 0) {
      memoryCuentasCache[existingIdx] = nuevaCuenta;
    } else {
      memoryCuentasCache.push(nuevaCuenta);
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CREAR_CUENTA',
    personaId: datos.personaId || undefined,
    personaNombre: datos.nombre,
    detalles: `Creación de cuenta para ${datos.nombre} (${datos.email}) con rol ${datos.rol}`,
  });

  return nuevaCuenta;
};

export const modificarCuenta = async (
  uid: string,
  datos: {
    nombre: string;
    email: string;
    username?: string;
    password?: string;
    rol: RolUsuario;
    personaId: string | null;
    activo?: boolean;
    tipoServicio?: any;
  },
  adminInfo: { uid: string; nombre: string }
): Promise<Cuenta | null> => {
  const anterior = await getCuentaByUid(uid);
  if (!anterior) return null;

  const cleanNombre = datos.rol === 'ADMIN' ? datos.nombre.trim() : getApellidoUG(datos.nombre);

  let passwordHash = anterior.passwordHash;
  let passwordSalt = anterior.passwordSalt;
  if (datos.password && datos.password.trim()) {
    const res = await hashPassword(datos.password.trim());
    passwordHash = res.hash;
    passwordSalt = res.salt;
  }

  const cuentaActualizada: Cuenta = {
    ...anterior,
    nombre: cleanNombre,
    email: datos.email.trim().toLowerCase(),
    username: datos.username ? datos.username.trim().toLowerCase() : anterior.username,
    passwordHash,
    passwordSalt,
    rol: datos.rol,
    personaId: datos.personaId || null,
    activo: datos.activo !== undefined ? datos.activo : anterior.activo,
    tipoServicio: datos.tipoServicio || anterior.tipoServicio || 'GUARDIA',
  };
  delete (cuentaActualizada as any).password;

  const docRef = doc(db, CUENTAS_COLLECTION, uid);
  await setDoc(docRef, sanitizeCuentaForFirestore(cuentaActualizada), { merge: true });

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = cuentaActualizada;
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: cuentaActualizada.personaId || undefined,
    personaNombre: cuentaActualizada.nombre,
    detalles: `Modificación de cuenta ${uid} (${cuentaActualizada.nombre}) con rol ${cuentaActualizada.rol}`,
    cambios: [
      { campo: 'nombre', anterior: anterior.nombre, nuevo: cuentaActualizada.nombre },
      { campo: 'email', anterior: anterior.email, nuevo: cuentaActualizada.email },
      { campo: 'rol', anterior: anterior.rol, nuevo: cuentaActualizada.rol },
      { campo: 'personaId', anterior: anterior.personaId, nuevo: cuentaActualizada.personaId },
    ],
  });

  return cuentaActualizada;
};

export const eliminarCuenta = async (
  uid: string,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  const cuentaAEliminar = await getCuentaByUid(uid);
  if (!cuentaAEliminar) return false;

  await deleteDoc(doc(db, CUENTAS_COLLECTION, uid));
  await deleteDoc(doc(db, CUENTA_LOCKS_COLLECTION, uid)).catch(() => {});

  if (memoryCuentasCache) {
    memoryCuentasCache = memoryCuentasCache.filter((c) => c.uid !== uid && c.id !== uid);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'ELIMINAR_CUENTA',
    personaId: cuentaAEliminar.personaId || undefined,
    personaNombre: cuentaAEliminar.nombre,
    detalles: `Eliminación manual de cuenta para ${cuentaAEliminar.nombre} (${cuentaAEliminar.email})`,
  });

  return true;
};

export const toggleEstadoCuenta = async (
  uid: string,
  nuevoEstado: boolean,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  const anterior = await getCuentaByUid(uid);
  if (!anterior) return false;

  const docRef = doc(db, CUENTAS_COLLECTION, uid);
  await setDoc(docRef, { activo: nuevoEstado }, { merge: true });

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = { ...memoryCuentasCache[idx], activo: nuevoEstado };
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: nuevoEstado ? 'ACTIVAR_CUENTA' : 'DESACTIVAR_CUENTA',
    personaId: anterior.personaId || undefined,
    personaNombre: anterior.nombre,
    detalles: nuevoEstado
      ? `Activación de cuenta para ${anterior.nombre}`
      : `Desactivación de cuenta para ${anterior.nombre}`,
    cambios: [{ campo: 'activo', anterior: anterior.activo, nuevo: nuevoEstado }],
  });

  return true;
};

export const actualizarUltimoAcceso = async (uid: string): Promise<void> => {
  try {
    const docRef = doc(db, CUENTAS_COLLECTION, uid);
    await setDoc(docRef, { ultimoAcceso: new Date().toISOString() }, { merge: true });
    if (memoryCuentasCache) {
      const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
      if (idx >= 0) {
        memoryCuentasCache[idx].ultimoAcceso = new Date().toISOString();
      }
    }
  } catch {
    // Non-critical background update
  }
};

export const actualizarPersonaCuenta = async (
  uid: string,
  personaId: string | null,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  const docRef = doc(db, CUENTAS_COLLECTION, uid);
  await setDoc(docRef, { personaId }, { merge: true });
  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx].personaId = personaId;
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: personaId || undefined,
    detalles: `Vinculación de cuenta ${uid} con ficha de persona ${personaId || 'ninguna'}`,
  });

  return true;
};

export const determinarEstadoAcceso = (personaId: string, cuentas: Cuenta[]): EstadoAcceso => {
  const cuenta = cuentas.find((c) => c.personaId === personaId);
  if (!cuenta) return 'SIN_CUENTA';
  if (!cuenta.activo) return 'DESACTIVADA';
  return 'ACTIVA';
};

export const eliminarCuentaPorPersonaId = async (
  personaId: string,
  adminInfo: { uid: string; nombre: string }
): Promise<boolean> => {
  const cuentaAEliminar = await getCuentaByPersonaId(personaId);
  if (cuentaAEliminar) {
    await deleteDoc(doc(db, CUENTAS_COLLECTION, cuentaAEliminar.uid));
    await deleteDoc(doc(db, CUENTA_LOCKS_COLLECTION, cuentaAEliminar.uid)).catch(() => {});

    if (memoryCuentasCache) {
      memoryCuentasCache = memoryCuentasCache.filter((c) => c.personaId !== personaId);
    }

    await registrarAuditLog({
      adminUid: adminInfo.uid,
      adminNombre: adminInfo.nombre,
      accion: 'ELIMINAR_CUENTA',
      personaId,
      personaNombre: cuentaAEliminar.nombre,
      detalles: `Eliminación automática de cuenta para ${cuentaAEliminar.nombre} tras baja de personal`,
    });

    return true;
  }
  return false;
};

export const actualizarNombreCuentaPorPersonaId = async (
  personaId: string,
  nuevoNombre: string,
  _adminInfo: { uid: string; nombre: string }
): Promise<void> => {
  const cuenta = await getCuentaByPersonaId(personaId);
  if (cuenta) {
    const docRef = doc(db, CUENTAS_COLLECTION, cuenta.uid);
    await setDoc(docRef, { nombre: nuevoNombre }, { merge: true });

    if (memoryCuentasCache) {
      const idx = memoryCuentasCache.findIndex((c) => c.personaId === personaId);
      if (idx >= 0) {
        memoryCuentasCache[idx].nombre = nuevoNombre;
      }
    }
  }
};

export const asegurarCuentasParaPersonas = async (
  personas: Persona[],
  purgeOrphans: boolean = false,
  tipoServicioScope?: TipoServicio
): Promise<Cuenta[]> => {
  let cuentasActuales: Cuenta[] = [];
  try {
    cuentasActuales = await getCuentas(true);
  } catch (err) {
    console.warn('asegurarCuentasParaPersonas abortado: error leyendo Firestore:', err);
    return [];
  }

  let cuentasActualizadas = [...cuentasActuales];

  if (purgeOrphans && personas && personas.length > 0) {
    const validPersonaIds = new Set(personas.map((p) => p.id));
    const cuentasAEliminar = cuentasActualizadas.filter((c) => {
      if (c.rol === 'ADMIN' || c.uid.startsWith('admin-')) return false;
      if (tipoServicioScope && (c.tipoServicio || 'GUARDIA') !== tipoServicioScope) return false;
      return !c.personaId || !validPersonaIds.has(c.personaId);
    });

    for (const c of cuentasAEliminar) {
      try {
        await deleteDoc(doc(db, CUENTAS_COLLECTION, c.uid));
      } catch (e) {
        console.warn('Error eliminando cuenta huérfana:', e);
      }
    }
    cuentasActualizadas = cuentasActualizadas.filter(
      (c) => !cuentasAEliminar.some((del) => del.uid === c.uid)
    );
  }

  for (const p of personas) {
    if (tipoServicioScope && (p.tipoServicio || 'GUARDIA') !== tipoServicioScope) {
      continue;
    }

    const cuentaExistente = cuentasActualizadas.find(
      (c) => c.personaId === p.id || c.uid === `user-${p.id}`
    );
    if (cuentaExistente) {
      continue;
    }

    const { username: defaultUser, email: defaultEmail } = buildUsuarioPortalCredentials(
      p.nombre,
      p.empleo
    );
    const { hash, salt } = await hashPassword(defaultUser);
    const nuevaCuenta: Cuenta = {
      id: `user-${p.id}`,
      uid: `user-${p.id}`,
      personaId: p.id,
      username: defaultUser,
      passwordHash: hash,
      passwordSalt: salt,
      email: defaultEmail,
      nombre: p.nombre,
      rol: 'USUARIO',
      tipoServicio: p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
      activo: p.activo !== undefined ? p.activo : true,
      requiereCambioCredenciales: true,
      fechaCreacion: p.fechaCreacion || new Date().toISOString(),
      ultimoAcceso: new Date().toISOString(),
    };

    try {
      await setDoc(doc(db, CUENTAS_COLLECTION, nuevaCuenta.uid), sanitizeCuentaForFirestore(nuevaCuenta));
      cuentasActualizadas.push(nuevaCuenta);
    } catch (e) {
      console.warn('Error creando cuenta para persona sin cuenta:', e);
    }
  }

  memoryCuentasCache = cuentasActualizadas;
  lastCuentasFetchTs = Date.now();
  return cuentasActualizadas;
};

/**
 * Restablece todas las cuentas USUARIO para que su próximo inicio de sesión
 * funcione como primer acceso (`usuario+rol` tanto en usuario como en contraseña),
 * limpiando los vínculos en `/auth_links` y `/cuenta_auth_locks`.
 */
export const restablecerPrimerAccesoGlobal = async (
  adminInfo: { uid: string; nombre: string },
  personasCatalogo: Persona[] = []
): Promise<{
  cuentasRestablecidas: number;
  authLinksEliminados: number;
  locksEliminados: number;
}> => {
  const cuentas = await getCuentas(true);
  const personasById = new Map<string, Persona>();
  personasCatalogo.forEach((p) => personasById.set(p.id, p));

  const userCuentas = cuentas.filter((c) => c.rol !== 'ADMIN');
  const userCuentaUids = new Set(userCuentas.map((c) => c.uid));

  const linksSnap = await getDocs(collection(db, AUTH_LINKS_COLLECTION));
  const locksSnap = await getDocs(collection(db, CUENTA_LOCKS_COLLECTION));

  const ops: Array<(batch: ReturnType<typeof writeBatch>) => void> = [];

  for (const cta of userCuentas) {
    const persona = cta.personaId ? personasById.get(cta.personaId) : undefined;
    const baseNombre = persona?.nombre || cta.nombre || cta.username || '';
    const baseEmpleo =
      persona?.empleo ||
      ((cta.username || '').toLowerCase().endsWith('rol1') ? 'ROL 1' : 'ROL 2');

    const { username: defaultUser, email: defaultEmail } = buildUsuarioPortalCredentials(
      baseNombre,
      baseEmpleo
    );
    const { hash, salt } = await hashPassword(defaultUser);

    ops.push((batch) => {
      batch.set(
        doc(db, CUENTAS_COLLECTION, cta.uid),
        {
          username: defaultUser,
          email: defaultEmail,
          requiereCambioCredenciales: true,
          passwordHash: hash,
          passwordSalt: salt,
        },
        { merge: true }
      );
    });
  }

  let authLinksEliminados = 0;
  linksSnap.forEach((d) => {
    const data = d.data() as any;
    if (!data?.cuentaUid || userCuentaUids.has(data.cuentaUid)) {
      authLinksEliminados++;
      ops.push((batch) => {
        batch.delete(doc(db, AUTH_LINKS_COLLECTION, d.id));
      });
    }
  });

  let locksEliminados = 0;
  locksSnap.forEach((d) => {
    if (userCuentaUids.has(d.id)) {
      locksEliminados++;
      ops.push((batch) => {
        batch.delete(doc(db, CUENTA_LOCKS_COLLECTION, d.id));
      });
    }
  });

  const BATCH_SIZE = 350;
  for (let i = 0; i < ops.length; i += BATCH_SIZE) {
    const batch = writeBatch(db);
    ops.slice(i, i + BATCH_SIZE).forEach((fn) => fn(batch));
    await batch.commit();
  }

  memoryCuentasCache = null;

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'SISTEMA_RESETEO',
    detalles: `Restablecimiento global de primer acceso ejecutado sobre ${userCuentas.length} cuentas de personal (${authLinksEliminados} vínculos y ${locksEliminados} bloqueos eliminados).`,
  });

  return {
    cuentasRestablecidas: userCuentas.length,
    authLinksEliminados,
    locksEliminados,
  };
};
