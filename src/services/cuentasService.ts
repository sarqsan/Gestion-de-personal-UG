import {
  collection,
  doc,
  getDocs,
  getDoc,
  getDocFromServer,
  setDoc,
  deleteDoc,
  query,
  where,
  writeBatch,
  type DocumentReference,
  type DocumentSnapshot,
} from 'firebase/firestore';
import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import {
  getAuth,
  signInWithEmailAndPassword,
  createUserWithEmailAndPassword,
  updatePassword,
  linkWithCredential,
  sendPasswordResetEmail,
  reauthenticateWithCredential,
  reauthenticateWithPopup,
  EmailAuthProvider,
  GoogleAuthProvider,
  signOut as fbSignOut,
} from 'firebase/auth';
import {
  auth,
  db,
  firebaseConfig,
  FIREBASE_RUNTIME_ENV,
  WRITE_BLOCKED_ERROR_MESSAGE,
} from '../firebase/config';
import { Cuenta, EstadoAcceso, Persona, RolUsuario, TipoServicio } from '../types';
import { registrarAuditLog } from './auditService';
import { normalizarApellidoParaLogin, getRolSuffixParaLogin } from '../utils/credencialesHelper';
import { getApellidoUG } from '../utils/ugNomenclatura';
import {
  readScopedCache,
  writeScopedCache,
  clearScopedCache,
} from '../utils/cacheTimestampHelper';

const CUENTAS_COLLECTION = 'cuentas';
const AUTH_LINKS_COLLECTION = 'auth_links';
const CUENTA_LOCKS_COLLECTION = 'cuenta_auth_locks';
const CUENTAS_ADMIN_CACHE_KEY = 'cuentas_admin';
const AUTH_LINK_CACHE_PREFIX = 'auth_link_';
const CUENTA_SELF_CACHE_PREFIX = 'cuenta_self_';
const CACHE_TTL_MS = 10 * 60 * 1000;
const AUTH_LINK_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const CUENTA_SELF_CACHE_TTL_MS = 5 * 60 * 1000;

export const OWNER_ADMIN_EMAIL = 'sarqsan2@gmail.com';

export const isQuotaExceededError = (err: any): boolean => {
  if (!err) return false;
  if (err?.code === 'resource-exhausted') return true;
  const msg = String(err?.message || err || '');
  return /resource-exhausted|quota exceeded/i.test(msg);
};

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
  clearScopedCache(CUENTAS_ADMIN_CACHE_KEY);
  clearScopedCache(AUTH_LINK_CACHE_PREFIX);
  clearScopedCache(CUENTA_SELF_CACHE_PREFIX);
  if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined') {
    try {
      const toRemove: string[] = [];
      for (let i = 0; i < sessionStorage.length; i++) {
        const k = sessionStorage.key(i);
        if (k && k.startsWith('app_last_access_synced_')) {
          toRemove.push(k);
        }
      }
      toRemove.forEach((k) => sessionStorage.removeItem(k));
    } catch {
      // Ignore storage errors
    }
  }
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
): { candidateEmail: string; defaultUsername: string | null; isUsuarioRolPattern: boolean } | null => {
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
      isUsuarioRolPattern: false,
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
    isUsuarioRolPattern: true,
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

  if (!forceRefresh) {
    const scopedCuentas = readScopedCache<Cuenta[]>(CUENTAS_ADMIN_CACHE_KEY, CACHE_TTL_MS);
    if (scopedCuentas && scopedCuentas.length > 0) {
      memoryCuentasCache = scopedCuentas;
      lastCuentasFetchTs = Date.now();
      return memoryCuentasCache;
    }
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
      if (cuentas.length > 0) {
        writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, cuentas);
      }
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

const AUTH_READ_TIMEOUT_MS = 8000;

const withAuthReadTimeout = <T,>(promise: Promise<T>, label: string): Promise<T> => {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err: any = new Error(`Tiempo de espera agotado (${label})`);
      err.code = 'unavailable';
      reject(err);
    }, AUTH_READ_TIMEOUT_MS);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      }
    );
  });
};

const getDocWithServerFallback = async (ref: DocumentReference): Promise<DocumentSnapshot> => {
  const snap = await withAuthReadTimeout(getDoc(ref), `getDoc:${ref.path}`);
  const isFromCache = Boolean(snap.metadata?.fromCache);
  if (!snap.exists() && isFromCache) {
    try {
      return await withAuthReadTimeout(getDocFromServer(ref), `getDocFromServer:${ref.path}`);
    } catch {
      // Si el servidor falla en fallback, propagar o devolver según corresponda:
      // lanzamos error transitorio para no confundir falta de red con cuenta inexistente.
      const err: any = new Error('No se pudo confirmar la cuenta con el servidor.');
      err.code = 'unavailable';
      throw err;
    }
  }
  return snap;
};

/**
 * Resuelve el uid de cuenta asociado a un Firebase Auth UID (directo o vía /auth_links/{fbUid}).
 */
export const resolveCuentaUidFromFirebaseUid = async (firebaseUid: string): Promise<string> => {
  if (!firebaseUid) return '';
  const cachedLinked = readScopedCache<string>(
    `${AUTH_LINK_CACHE_PREFIX}${firebaseUid}`,
    AUTH_LINK_CACHE_TTL_MS,
    firebaseUid
  );
  if (cachedLinked) {
    return cachedLinked;
  }
  try {
    const linkSnap = await getDocWithServerFallback(doc(db, AUTH_LINKS_COLLECTION, firebaseUid));
    if (linkSnap.exists()) {
      const data = linkSnap.data() as any;
      if (data?.cuentaUid && typeof data.cuentaUid === 'string') {
        writeScopedCache(
          `${AUTH_LINK_CACHE_PREFIX}${firebaseUid}`,
          data.cuentaUid,
          firebaseUid
        );
        return data.cuentaUid;
      }
    }
  } catch (err) {
    if (isQuotaExceededError(err)) {
      throw err;
    }
    // Propagate transient error only when called strictly; direct fallback here returns firebaseUid
  }
  return firebaseUid;
};

export interface CuentaLookupResult {
  cuenta: Cuenta | null;
  transientError?: boolean;
  error?: unknown;
}

/**
 * Busca la cuenta asociada a un UID distinguiendo entre "no existe / inactiva" y "error de red / caché".
 */
export const fetchCuentaByUidStrict = async (
  uid: string,
  options?: { forceRefresh?: boolean }
): Promise<CuentaLookupResult> => {
  if (!uid) return { cuenta: null, transientError: false };

  if (!options?.forceRefresh) {
    const cachedSelf = readScopedCache<Cuenta>(
      `${CUENTA_SELF_CACHE_PREFIX}${uid}`,
      CUENTA_SELF_CACHE_TTL_MS,
      uid
    );
    if (cachedSelf) {
      if (memoryCuentasCache) {
        const idx = memoryCuentasCache.findIndex((c) => c.uid === cachedSelf.uid || c.id === cachedSelf.uid);
        if (idx >= 0) memoryCuentasCache[idx] = cachedSelf;
        else memoryCuentasCache.push(cachedSelf);
      }
      return { cuenta: cachedSelf, transientError: false };
    }
  }

  try {
    // Si ya conocemos el vínculo /auth_links/{uid} -> cuentaUid, ir directamente a cuentas/{linkedUid}
    const cachedLinkedUid = !options?.forceRefresh
      ? readScopedCache<string>(`${AUTH_LINK_CACHE_PREFIX}${uid}`, AUTH_LINK_CACHE_TTL_MS, uid)
      : null;

    if (cachedLinkedUid && cachedLinkedUid !== uid) {
      const linkedDirectSnap = await getDocWithServerFallback(doc(db, CUENTAS_COLLECTION, cachedLinkedUid));
      if (linkedDirectSnap.exists()) {
        const cuenta = { id: linkedDirectSnap.id, ...(linkedDirectSnap.data() as Omit<Cuenta, 'id'>) };
        writeScopedCache(`${CUENTA_SELF_CACHE_PREFIX}${uid}`, cuenta, uid);
        return { cuenta, transientError: false };
      }
      clearScopedCache(`${AUTH_LINK_CACHE_PREFIX}${uid}`);
    }

    const docRef = doc(db, CUENTAS_COLLECTION, uid);
    const docSnap = await getDocWithServerFallback(docRef);
    if (docSnap.exists()) {
      const cuenta = { id: docSnap.id, ...(docSnap.data() as Omit<Cuenta, 'id'>) };
      writeScopedCache(`${CUENTA_SELF_CACHE_PREFIX}${uid}`, cuenta, uid);
      if (memoryCuentasCache) {
        const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
        if (idx >= 0) memoryCuentasCache[idx] = cuenta;
        else memoryCuentasCache.push(cuenta);
      }
      return { cuenta, transientError: false };
    }

    const linkSnap = await getDocWithServerFallback(doc(db, AUTH_LINKS_COLLECTION, uid));
    if (linkSnap.exists()) {
      const linkData = linkSnap.data() as any;
      const linkedUid = typeof linkData?.cuentaUid === 'string' ? linkData.cuentaUid : '';
      if (linkedUid) {
        writeScopedCache(`${AUTH_LINK_CACHE_PREFIX}${uid}`, linkedUid, uid);
        if (linkedUid !== uid) {
          const linkedSnap = await getDocWithServerFallback(doc(db, CUENTAS_COLLECTION, linkedUid));
          if (linkedSnap.exists()) {
            const cuenta = { id: linkedSnap.id, ...(linkedSnap.data() as Omit<Cuenta, 'id'>) };
            writeScopedCache(`${CUENTA_SELF_CACHE_PREFIX}${uid}`, cuenta, uid);
            return { cuenta, transientError: false };
          }
        }
      }
    }

    return { cuenta: null, transientError: false };
  } catch (error) {
    console.warn('Error leyendo cuenta de Firestore por UID:', error);
    const memMatch = memoryCuentasCache?.find((c) => c.uid === uid || c.id === uid) || null;
    if (memMatch) return { cuenta: memMatch, transientError: false };

    const staleSelf = readScopedCache<Cuenta>(
      `${CUENTA_SELF_CACHE_PREFIX}${uid}`,
      Number.MAX_SAFE_INTEGER,
      uid
    );
    if (staleSelf) return { cuenta: staleSelf, transientError: false };

    if (isQuotaExceededError(error)) {
      throw error;
    }
    return { cuenta: null, transientError: true, error };
  }
};

/**
 * Obtiene una cuenta específica por su UID de cuenta (o resuelve enlace si corresponde).
 */
export const getCuentaByUid = async (
  uid: string,
  options?: { forceRefresh?: boolean }
): Promise<Cuenta | null> => {
  const res = await fetchCuentaByUidStrict(uid, options);
  return res.cuenta;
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
  const linkRef = doc(db, AUTH_LINKS_COLLECTION, firebaseUid);
  const existingLock = await getDocWithServerFallback(lockRef);
  if (existingLock.exists()) {
    const lockData = existingLock.data() as any;
    if (lockData?.firebaseUid === firebaseUid) {
      // Auto-reparación si existía el bloqueo pero faltaba /auth_links/{firebaseUid}
      const existingLink = await getDocWithServerFallback(linkRef);
      if (!existingLink.exists()) {
        await setDoc(linkRef, {
          firebaseUid,
          cuentaUid,
          email: authEmail.toLowerCase(),
          createdAt: new Date().toISOString(),
        });
      }
      writeScopedCache(`${AUTH_LINK_CACHE_PREFIX}${firebaseUid}`, cuentaUid, firebaseUid);
      return true;
    }
    return false;
  }

  const now = new Date().toISOString();
  const batch = writeBatch(db);
  batch.set(linkRef, {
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
  writeScopedCache(`${AUTH_LINK_CACHE_PREFIX}${firebaseUid}`, cuentaUid, firebaseUid);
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
  const rawIdent = (identificador || '').trim();
  const parsed = parseUsuarioLoginIdentifier(rawIdent);
  const cleanPass = (pass || '').trim();

  if (!rawIdent || !cleanPass) {
    return {
      success: false,
      error: 'Introduce tu usuario+rol (ej: sanchezrol1) o correo de administrador y tu contraseña.',
    };
  }

  if (!parsed) {
    return {
      success: false,
      error:
        'Para iniciar sesión como Administrador con contraseña, introduce tu correo electrónico completo (ej: tu_correo@gmail.com o nombre@grupo.local). El personal usa apellido+rol (ej: sanchezrol1).',
    };
  }

  const { candidateEmail, defaultUsername, isUsuarioRolPattern } = parsed;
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
      if (!adminCuenta) {
        const now = new Date().toISOString();
        return {
          success: true,
          cuenta: {
            id: fbUid,
            uid: fbUid,
            personaId: null,
            email: OWNER_ADMIN_EMAIL,
            nombre: cred.user.displayName || 'Administrador',
            rol: 'ADMIN',
            activo: true,
            requiereCambioCredenciales: false,
            fechaCreacion: now,
            ultimoAcceso: now,
          },
        };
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

    writeScopedCache(`${CUENTA_SELF_CACHE_PREFIX}${fbUid}`, cuenta, fbUid);
    if (cuenta.uid && cuenta.uid !== fbUid) {
      writeScopedCache(`${AUTH_LINK_CACHE_PREFIX}${fbUid}`, cuenta.uid, fbUid);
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

  // Si usó correo completo (@), no intentar flujo de Primer Acceso usuario+rol
  if (!isUsuarioRolPattern) {
    return {
      success: false,
      error:
        'Correo electrónico o contraseña incorrectos. Verifica que has escrito tu correo completo y tu contraseña actual.',
    };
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

      writeScopedCache(`${AUTH_LINK_CACHE_PREFIX}${fbUid}`, cuenta.uid, fbUid);
      writeScopedCache(`${CUENTA_SELF_CACHE_PREFIX}${fbUid}`, cuenta, fbUid);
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
 * Actualiza o vincula la contraseña en Firebase Auth para el usuario actual
 * y marca `requiereCambioCredenciales: false` en Firestore.
 * Si la cuenta solo estaba autenticada con Google, vincula el proveedor `password`
 * mediante `linkWithCredential` para habilitar el acceso por correo + contraseña.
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
    const providers = (currentUser.providerData || []).map((p) => p.providerId);
    const hasPasswordProvider = providers.includes('password');
    const userEmail = (currentUser.email || '').trim();

    const applyPasswordToAuthUser = async () => {
      if (!hasPasswordProvider && userEmail) {
        try {
          const emailCred = EmailAuthProvider.credential(userEmail, passTrim);
          await linkWithCredential(currentUser, emailCred);
          await currentUser.reload().catch(() => {});
          return;
        } catch (linkErr: any) {
          const linkCode = linkErr?.code || '';
          if (
            linkCode === 'auth/provider-already-linked' ||
            linkCode === 'auth/credential-already-in-use'
          ) {
            await updatePassword(currentUser, passTrim);
            await currentUser.reload().catch(() => {});
            return;
          }
          throw linkErr;
        }
      }
      await updatePassword(currentUser, passTrim);
      await currentUser.reload().catch(() => {});
    };

    try {
      await applyPasswordToAuthUser();
    } catch (err: any) {
      if (err?.code === 'auth/requires-recent-login') {
        if (hasPasswordProvider && currentPassword && currentPassword.trim() && userEmail) {
          const cred = EmailAuthProvider.credential(userEmail, currentPassword.trim());
          await reauthenticateWithCredential(currentUser, cred);
          await applyPasswordToAuthUser();
        } else if (providers.includes('google.com')) {
          await reauthenticateWithPopup(currentUser, new GoogleAuthProvider());
          await applyPasswordToAuthUser();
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

  clearScopedCache(CUENTA_SELF_CACHE_PREFIX);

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
 * Envía un correo oficial de restablecimiento de contraseña mediante Firebase Auth
 * para cuentas con dirección de correo real (no dominios internos .local / @portal.es).
 */
export const enviarCorreoRestablecimientoPassword = async (email: string): Promise<void> => {
  const cleanEmail = (email || '').trim().toLowerCase();
  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Introduce un correo electrónico válido para enviar el enlace de restablecimiento.');
  }
  if (cleanEmail.endsWith('.local') || cleanEmail.endsWith('@portal.es')) {
    throw new Error(
      'Las cuentas con dominio interno (.local o @portal.es) no tienen buzón de correo real para recibir enlaces de restablecimiento.'
    );
  }
  await sendPasswordResetEmail(auth, cleanEmail);
};

/**
 * Provisiona un usuario real en Firebase Authentication sin cerrar la sesión del Administrador
 * actual usando una instancia secundaria efímera de Firebase App, y enlaza /auth_links + /cuenta_auth_locks.
 */
export const provisionarFirebaseAuthSecundario = async (
  email: string,
  password: string,
  cuentaUid: string
): Promise<{ firebaseUid: string }> => {
  const cleanEmail = (email || '').trim().toLowerCase();
  const cleanPass = (password || '').trim();

  if (!cleanEmail || !cleanEmail.includes('@')) {
    throw new Error('Introduce un correo electrónico válido para registrar el acceso en Firebase Auth.');
  }
  if (cleanPass.length < 6) {
    throw new Error('La contraseña debe tener al menos 6 caracteres.');
  }
  if (FIREBASE_RUNTIME_ENV.blockWrites) {
    throw new Error(WRITE_BLOCKED_ERROR_MESSAGE);
  }

  const secAppName = `provision-auth-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  let secApp: FirebaseApp | null = null;
  let secAuth: ReturnType<typeof getAuth> | null = null;
  let createdCredUser: any = null;

  try {
    secApp = initializeApp(firebaseConfig, secAppName);
    secAuth = getAuth(secApp);

    const cred = await createUserWithEmailAndPassword(secAuth, cleanEmail, cleanPass);
    createdCredUser = cred.user;
    const newFbUid = cred.user.uid;

    const existingLockSnap = await getDoc(doc(db, CUENTA_LOCKS_COLLECTION, cuentaUid));
    const oldFbUid = existingLockSnap.exists()
      ? (existingLockSnap.data() as any)?.firebaseUid
      : null;

    const now = new Date().toISOString();
    const batch = writeBatch(db);
    if (oldFbUid && typeof oldFbUid === 'string' && oldFbUid !== newFbUid) {
      batch.delete(doc(db, AUTH_LINKS_COLLECTION, oldFbUid));
    }
    batch.set(doc(db, AUTH_LINKS_COLLECTION, newFbUid), {
      firebaseUid: newFbUid,
      cuentaUid,
      email: cleanEmail,
      createdAt: now,
    });
    batch.set(doc(db, CUENTA_LOCKS_COLLECTION, cuentaUid), {
      cuentaUid,
      firebaseUid: newFbUid,
      email: cleanEmail,
      lockedAt: now,
    });
    await batch.commit();

    return { firebaseUid: newFbUid };
  } catch (err: any) {
    // Si la escritura de enlaces en Firestore falló tras crear el usuario en Auth, revertir Auth
    if (createdCredUser) {
      await createdCredUser.delete().catch(() => {});
    }

    const code = err?.code || '';
    if (code === 'auth/email-already-in-use') {
      const isInternalDomain = cleanEmail.endsWith('.local') || cleanEmail.endsWith('@portal.es');
      if (isInternalDomain) {
        throw new Error(
          `La cuenta ${cleanEmail} ya está registrada en Firebase Authentication. Desde el navegador otro administrador no puede sobrescribir una clave existente: el titular debe cambiarla desde su sesión («Clave»), o puedes eliminar ese usuario en Firebase Console → Authentication → Users y volver a guardarlo aquí.`
        );
      }
      throw new Error(
        `La cuenta ${cleanEmail} ya existe en Firebase Authentication. Otro administrador no puede sobrescribir directamente su clave desde la web: usa el botón «Enviar email de restablecimiento» o pídele al titular que la cambie desde su sesión («Clave»).`
      );
    }
    if (code === 'auth/invalid-email') {
      throw new Error('El formato del correo electrónico no es válido para Firebase Authentication.');
    }
    if (code === 'auth/weak-password') {
      throw new Error('La contraseña debe tener al menos 6 caracteres.');
    }
    throw err;
  } finally {
    if (secAuth) {
      await fbSignOut(secAuth).catch(() => {});
    }
    if (secApp) {
      await deleteApp(secApp).catch(() => {});
    }
  }
};

/**
 * Crea una nueva cuenta en Firestore (uso exclusivo de ADMIN).
 * Si se indica contraseña (>= 6 caracteres), también provisiona la identidad en Firebase Auth.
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
  const passTrim = (datos.password || '').trim();
  if (passTrim && passTrim.length < 6) {
    throw new Error('La contraseña debe tener al menos 6 caracteres.');
  }
  if (passTrim && FIREBASE_RUNTIME_ENV.blockWrites) {
    throw new Error(WRITE_BLOCKED_ERROR_MESSAGE);
  }

  const docRef = doc(db, CUENTAS_COLLECTION, datos.uid);
  const now = new Date().toISOString();

  const cleanEmail = datos.email.toLowerCase().trim();
  const cleanUsername = datos.username ? datos.username.trim().toLowerCase() : undefined;
  let resolvedTipoServicio: TipoServicio = datos.tipoServicio || 'GUARDIA';
  if (!datos.tipoServicio && datos.personaId) {
    try {
      const pSnap = await getDoc(doc(db, 'personas', datos.personaId));
      if (pSnap.exists()) {
        const pData = pSnap.data() as any;
        resolvedTipoServicio =
          pData?.tipoServicio || (pData?.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
      }
    } catch {
      // Fallback to GUARDIA if persona lookup fails
    }
  }
  const requiresChange =
    datos.rol === 'ADMIN'
      ? false
      : passTrim && cleanUsername && passTrim.toLowerCase() !== cleanUsername
        ? false
        : true;

  const nuevaCuenta: Cuenta = {
    id: datos.uid,
    uid: datos.uid,
    personaId: datos.personaId,
    username: cleanUsername,
    email: cleanEmail,
    nombre: datos.nombre.trim(),
    rol: datos.rol,
    tipoServicio: resolvedTipoServicio,
    requiereCambioCredenciales: requiresChange,
    activo: datos.activo !== undefined ? datos.activo : true,
    fechaCreacion: now,
    ultimoAcceso: now,
  };

  await setDoc(docRef, sanitizeCuentaForFirestore(nuevaCuenta));

  if (passTrim) {
    try {
      await provisionarFirebaseAuthSecundario(cleanEmail, passTrim, nuevaCuenta.uid);
    } catch (provErr) {
      await deleteDoc(docRef).catch(() => {});
      throw provErr;
    }
  }

  if (memoryCuentasCache) {
    const existingIdx = memoryCuentasCache.findIndex((c) => c.uid === datos.uid);
    if (existingIdx >= 0) {
      memoryCuentasCache[existingIdx] = nuevaCuenta;
    } else {
      memoryCuentasCache.push(nuevaCuenta);
    }
    writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'CREAR_CUENTA',
    personaId: datos.personaId || undefined,
    personaNombre: datos.nombre,
    detalles: `Creación de cuenta para ${datos.nombre} (${cleanEmail}) con rol ${datos.rol}`,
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
  const cleanEmail = datos.email.trim().toLowerCase();
  const cleanUsername = datos.username ? datos.username.trim().toLowerCase() : anterior.username;
  const passTrim = (datos.password || '').trim();

  if (passTrim && passTrim.length < 6) {
    throw new Error('La contraseña debe tener al menos 6 caracteres.');
  }
  if (passTrim && FIREBASE_RUNTIME_ENV.blockWrites) {
    throw new Error(WRITE_BLOCKED_ERROR_MESSAGE);
  }

  let requiereCambioCredenciales = anterior.requiereCambioCredenciales;

  if (passTrim) {
    const currentEmail = (auth.currentUser?.email || '').trim().toLowerCase();
    if (currentEmail && currentEmail === cleanEmail) {
      await actualizarCredencialesUsuario(uid, cleanUsername || '', passTrim);
    } else {
      await provisionarFirebaseAuthSecundario(cleanEmail, passTrim, uid);
    }
    if (datos.rol === 'ADMIN' || (cleanUsername && passTrim.toLowerCase() !== cleanUsername)) {
      requiereCambioCredenciales = false;
    }
  }

  let resolvedTipoServicio: TipoServicio =
    datos.tipoServicio || anterior.tipoServicio || 'GUARDIA';
  if (!datos.tipoServicio && datos.personaId) {
    try {
      const pSnap = await getDoc(doc(db, 'personas', datos.personaId));
      if (pSnap.exists()) {
        const pData = pSnap.data() as any;
        resolvedTipoServicio =
          pData?.tipoServicio || (pData?.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
      }
    } catch {
      // Keep existing tipoServicio fallback
    }
  }

  const cuentaActualizada: Cuenta = {
    ...anterior,
    nombre: cleanNombre,
    email: cleanEmail,
    username: cleanUsername,
    requiereCambioCredenciales:
      datos.rol === 'ADMIN' ? false : requiereCambioCredenciales,
    rol: datos.rol,
    personaId: datos.personaId || null,
    activo: datos.activo !== undefined ? datos.activo : anterior.activo,
    tipoServicio: resolvedTipoServicio,
  };
  delete (cuentaActualizada as any).password;
  delete (cuentaActualizada as any).passwordHash;
  delete (cuentaActualizada as any).passwordSalt;

  const docRef = doc(db, CUENTAS_COLLECTION, uid);
  await setDoc(docRef, sanitizeCuentaForFirestore(cuentaActualizada), { merge: true });

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = cuentaActualizada;
      writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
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
    writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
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
  clearScopedCache(CUENTA_SELF_CACHE_PREFIX);

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = { ...memoryCuentasCache[idx], activo: nuevoEstado };
      writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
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
  const syncKey = `app_last_access_synced_${uid}`;
  if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined') {
    try {
      if (sessionStorage.getItem(syncKey)) return;
    } catch {
      // Ignore sessionStorage errors
    }
  }
  try {
    const docRef = doc(db, CUENTAS_COLLECTION, uid);
    const now = new Date().toISOString();
    await setDoc(docRef, { ultimoAcceso: now }, { merge: true });
    if (typeof window !== 'undefined' && typeof sessionStorage !== 'undefined') {
      try {
        sessionStorage.setItem(syncKey, '1');
      } catch {
        // Ignore sessionStorage errors
      }
    }
    if (memoryCuentasCache) {
      const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
      if (idx >= 0) {
        memoryCuentasCache[idx].ultimoAcceso = now;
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
    const nuevaCuenta: Cuenta = {
      id: `user-${p.id}`,
      uid: `user-${p.id}`,
      personaId: p.id,
      username: defaultUser,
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
  if (cuentasActualizadas.length > 0) {
    writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, cuentasActualizadas);
  }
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

    ops.push((batch) => {
      batch.set(
        doc(db, CUENTAS_COLLECTION, cta.uid),
        {
          username: defaultUser,
          email: defaultEmail,
          requiereCambioCredenciales: true,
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
  lastCuentasFetchTs = 0;
  clearScopedCache(CUENTAS_ADMIN_CACHE_KEY);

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

/**
 * Asigna o actualiza la contraseña de una cuenta específica desde el panel de Administración.
 * - Si el administrador edita su propia sesión activa, actualiza vía `actualizarCredencialesUsuario`.
 * - Para cuentas de terceros, provisiona en Firebase Auth mediante instancia secundaria
 *   (requiere que el correo aún no exista en Auth, o haberlo eliminado antes en Firebase Console).
 */
export const asignarPasswordCuentaAdmin = async (
  uid: string,
  nuevaPassword: string,
  adminInfo: { uid: string; nombre: string },
  options?: { requerirCambioEnLogin?: boolean }
): Promise<Cuenta> => {
  const passTrim = (nuevaPassword || '').trim();
  if (passTrim.length < 6) {
    throw new Error('La contraseña debe tener al menos 6 caracteres.');
  }
  if (FIREBASE_RUNTIME_ENV.blockWrites) {
    throw new Error(WRITE_BLOCKED_ERROR_MESSAGE);
  }

  const anterior = await getCuentaByUid(uid);
  if (!anterior) {
    throw new Error('No se encontró la cuenta seleccionada.');
  }

  const cleanEmail = (anterior.email || '').trim().toLowerCase();
  const cleanUsername = (anterior.username || '').trim().toLowerCase();
  const currentEmail = (auth.currentUser?.email || '').trim().toLowerCase();

  if (currentEmail && currentEmail === cleanEmail) {
    await actualizarCredencialesUsuario(uid, cleanUsername, passTrim);
  } else {
    await provisionarFirebaseAuthSecundario(cleanEmail, passTrim, uid);
  }

  const matchesInitialUser = Boolean(cleanUsername && passTrim.toLowerCase() === cleanUsername);
  const requiereCambio =
    anterior.rol === 'ADMIN'
      ? false
      : Boolean(options?.requerirCambioEnLogin) || matchesInitialUser;

  const docRef = doc(db, CUENTAS_COLLECTION, uid);
  await setDoc(
    docRef,
    {
      requiereCambioCredenciales: requiereCambio,
    },
    { merge: true }
  );

  const actualizada: Cuenta = {
    ...anterior,
    requiereCambioCredenciales: requiereCambio,
  };
  delete (actualizada as any).password;
  delete (actualizada as any).passwordHash;
  delete (actualizada as any).passwordSalt;

  clearScopedCache(CUENTA_SELF_CACHE_PREFIX);

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = actualizada;
      writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: actualizada.personaId || undefined,
    personaNombre: actualizada.nombre,
    detalles: `Asignación administrativa de nueva contraseña para ${actualizada.nombre} (${actualizada.username || cleanEmail})`,
  });

  return actualizada;
};

/**
 * Restablece una única cuenta USUARIO a su estado de Primer Acceso (`usuario+rol`),
 * limpiando únicamente sus vínculos en `/auth_links` y `/cuenta_auth_locks`.
 */
export const restablecerPrimerAccesoIndividual = async (
  uid: string,
  adminInfo: { uid: string; nombre: string },
  personasCatalogo: Persona[] = []
): Promise<{
  cuenta: Cuenta;
  authLinksEliminados: number;
  lockEliminado: boolean;
}> => {
  if (FIREBASE_RUNTIME_ENV.blockWrites) {
    throw new Error(WRITE_BLOCKED_ERROR_MESSAGE);
  }

  const cta = await getCuentaByUid(uid);
  if (!cta) {
    throw new Error('No se encontró la cuenta seleccionada.');
  }
  if (cta.rol === 'ADMIN') {
    throw new Error('El restablecimiento a primer acceso solo aplica a cuentas de personal (USUARIO).');
  }

  let persona = cta.personaId ? personasCatalogo.find((p) => p.id === cta.personaId) : undefined;
  if (!persona && cta.personaId) {
    try {
      const pSnap = await getDoc(doc(db, 'personas', cta.personaId));
      if (pSnap.exists()) {
        persona = { id: pSnap.id, ...(pSnap.data() as Omit<Persona, 'id'>) };
      }
    } catch {
      // Fallback to cuenta fields
    }
  }

  const baseNombre = persona?.nombre || cta.nombre || cta.username || '';
  const baseEmpleo =
    persona?.empleo ||
    ((cta.username || '').toLowerCase().endsWith('rol1') ? 'ROL 1' : 'ROL 2');

  const { username: defaultUser, email: defaultEmail } = buildUsuarioPortalCredentials(
    baseNombre,
    baseEmpleo
  );

  const linksSnap = await getDocs(
    query(collection(db, AUTH_LINKS_COLLECTION), where('cuentaUid', '==', uid))
  );
  const lockRef = doc(db, CUENTA_LOCKS_COLLECTION, uid);
  const lockSnap = await getDoc(lockRef);

  const batch = writeBatch(db);
  batch.set(
    doc(db, CUENTAS_COLLECTION, uid),
    {
      username: defaultUser,
      email: defaultEmail,
      requiereCambioCredenciales: true,
    },
    { merge: true }
  );

  let authLinksEliminados = 0;
  linksSnap.forEach((d) => {
    authLinksEliminados++;
    batch.delete(doc(db, AUTH_LINKS_COLLECTION, d.id));
  });

  let lockEliminado = false;
  if (lockSnap.exists()) {
    lockEliminado = true;
    batch.delete(lockRef);
  }

  await batch.commit();

  const actualizada: Cuenta = {
    ...cta,
    username: defaultUser,
    email: defaultEmail,
    requiereCambioCredenciales: true,
  };
  delete (actualizada as any).password;
  delete (actualizada as any).passwordHash;
  delete (actualizada as any).passwordSalt;

  if (memoryCuentasCache) {
    const idx = memoryCuentasCache.findIndex((c) => c.uid === uid || c.id === uid);
    if (idx >= 0) {
      memoryCuentasCache[idx] = actualizada;
      writeScopedCache(CUENTAS_ADMIN_CACHE_KEY, memoryCuentasCache);
    }
  }

  await registrarAuditLog({
    adminUid: adminInfo.uid,
    adminNombre: adminInfo.nombre,
    accion: 'MODIFICAR_PERSONA',
    personaId: actualizada.personaId || undefined,
    personaNombre: actualizada.nombre,
    detalles: `Restablecimiento individual de primer acceso para ${actualizada.nombre} (${defaultUser}; ${authLinksEliminados} vínculos y ${lockEliminado ? 1 : 0} bloqueo eliminados).`,
  });

  return {
    cuenta: actualizada,
    authLinksEliminados,
    lockEliminado,
  };
};

