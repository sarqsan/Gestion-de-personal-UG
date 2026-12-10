import React, { createContext, useContext, useEffect, useRef, useState } from 'react';
import {
  signInWithPopup,
  GoogleAuthProvider,
  signOut as fbSignOut,
  onAuthStateChanged,
  User as FirebaseUser,
} from 'firebase/auth';
import { doc, setDoc } from 'firebase/firestore';
import { auth, db, testConnection } from './config';
import { Cuenta, Persona, RolUsuario } from '../types';
import {
  OWNER_ADMIN_EMAIL,
  fetchCuentaByUidStrict,
  actualizarUltimoAcceso,
  autenticarUsuarioPorCredenciales,
  clearCuentasCache,
  isQuotaExceededError,
} from '../services/cuentasService';
import {
  getPersonaById,
  getPersonas,
  getPersonasPublicas,
  clearPersonasCache,
  sanitizePersonaForUser,
} from '../services/personasService';
import { clearCuadrantesCache } from '../services/cuadranteService';
import { clearCambiosCache } from '../services/cambiosService';
import { clearAusenciasUSCache } from '../services/ausenciasUSService';
import { clearNotificacionesCache } from '../services/notificacionesService';
import { clearPatrullasCache } from '../services/patrullaService';
import { clearIncidenciasCache } from '../services/ausenciasService';
import { clearAuditLogsCache } from '../services/auditService';
import { desregistrarDispositivoFCM } from '../services/fcmTokenService';
import { initFCMClient } from '../services/pushNotificationService';

interface AuthContextType {
  firebaseUser: FirebaseUser | null;
  currentCuenta: Cuenta | null;
  currentPersona: Persona | null;
  personas: Persona[];
  rol: RolUsuario | null;
  isAdmin: boolean;
  isUsuario: boolean;
  isAdminPreviewMode: boolean;
  loading: boolean;
  authError: string | null;
  clearAuthError: () => void;
  loginWithGoogle: () => Promise<{ success: boolean; message?: string }>;
  loginWithCredentials: (
    identificador: string,
    pass: string
  ) => Promise<{ success: boolean; cuenta?: Cuenta; message?: string }>;
  verComoUsuario: (persona: Persona) => Promise<void>;
  volverModoAdmin: () => Promise<void>;
  logout: () => Promise<void>;
  refreshUserData: () => Promise<void>;
  refreshPersonas: (options?: { forceRefresh?: boolean }) => Promise<void>;
  resetSessionAndReload: () => Promise<void>;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

const QUOTA_EXCEEDED_USER_MSG =
  'Límite diario gratuito de lecturas de Firestore alcanzado (50.000 lecturas/día). La cuota se restablece automáticamente a las 09:00 (hora peninsular española / 00:00 hora del Pacífico).';

const purgeCachedLocalStorage = () => {
  if (typeof window === 'undefined' || typeof localStorage === 'undefined') return;
  try {
    const exactKeys = new Set([
      'app_active_uid',
      'admin_impersonator_uid',
      'admin_impersonator_nombre',
      'cuentas_usuarios_store_v1',
      'cuadrantes_maestros_cache_v9',
      'cuadrantes_servicios_cache_v9',
      'solicitudes_cambio_store_v2',
      'documentos_cambios_firmados_store_v2',
      'solicitudes_ausencias_us_cache_v1',
      'patrullas_cache_v1',
      'patrullas_audit_cache_v1',
      'incidencias_ausencia_cache_v2',
    ]);
    const keysToRemove: string[] = [];
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i);
      if (
        k &&
        (k.startsWith('app_cached_') ||
          k.startsWith('notificaciones_cache_') ||
          exactKeys.has(k))
      ) {
        keysToRemove.push(k);
      }
    }
    keysToRemove.forEach((k) => localStorage.removeItem(k));
  } catch {
    // Ignore storage access errors
  }
};

type LoadUserResult = {
  status: 'ok' | 'unauthorized' | 'quota_exceeded' | 'error';
  cuenta: Cuenta | null;
};

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [firebaseUser, setFirebaseUser] = useState<FirebaseUser | null>(null);
  const [currentCuenta, setCurrentCuenta] = useState<Cuenta | null>(null);
  const [currentPersona, setCurrentPersona] = useState<Persona | null>(null);
  const [previewPersona, setPreviewPersona] = useState<Persona | null>(null);
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const manualAuthInProgressRef = useRef(false);
  const resolvedAuthCycleRef = useRef(false);

  const loadUserData = async (
    user: FirebaseUser,
    options?: { forceRefresh?: boolean }
  ): Promise<LoadUserResult> => {
    try {
      const lookup = await fetchCuentaByUidStrict(user.uid, options);
      let cuenta = lookup.cuenta;
      const userEmail = (user.email || '').trim().toLowerCase();
      const isBootstrapOwner =
        !user.isAnonymous &&
        userEmail === OWNER_ADMIN_EMAIL &&
        user.emailVerified === true;

      if (lookup.transientError && !isBootstrapOwner) {
        setAuthError(
          'No se pudo conectar con el servidor para validar tu perfil. Pulsa «Reintentar acceso» o «Reiniciar sesión limpia».'
        );
        return { status: 'error', cuenta: null };
      }

      if (!cuenta && isBootstrapOwner) {
        const now = new Date().toISOString();
        cuenta = {
          id: user.uid,
          uid: user.uid,
          personaId: null,
          email: OWNER_ADMIN_EMAIL,
          nombre: user.displayName || 'Administrador',
          rol: 'ADMIN',
          activo: true,
          requiereCambioCredenciales: false,
          fechaCreacion: now,
          ultimoAcceso: now,
        };
        try {
          await setDoc(doc(db, 'cuentas', user.uid), cuenta);
        } catch (e) {
          console.warn('Sync bootstrap ADMIN diferida:', e);
        }
      }

      if (!cuenta || !cuenta.activo) {
        setCurrentCuenta(null);
        setCurrentPersona(null);
        setPreviewPersona(null);
        setPersonas([]);
        return { status: 'unauthorized', cuenta: null };
      }

      setAuthError(null);
      setCurrentCuenta(cuenta);
      actualizarUltimoAcceso(cuenta.uid).catch(() => {});

      let persona: Persona | null = null;
      if (cuenta.personaId) {
        try {
          persona = await getPersonaById(cuenta.personaId);
        } catch (pErr) {
          if (isQuotaExceededError(pErr)) {
            setAuthError(QUOTA_EXCEEDED_USER_MSG);
          }
        }
      }
      setCurrentPersona(persona);

      const isAdminUser = cuenta.rol === 'ADMIN';
      const userTipoServicio = cuenta.tipoServicio || persona?.tipoServicio || 'GUARDIA';
      try {
        const personList = isAdminUser
          ? await getPersonas({ activoOnly: true })
          : await getPersonasPublicas(cuenta.personaId, false, userTipoServicio);
        setPersonas(personList || []);
      } catch (listErr) {
        if (isQuotaExceededError(listErr)) {
          console.warn('Cuota alcanzada cargando listado de personal:', listErr);
          setAuthError(QUOTA_EXCEEDED_USER_MSG);
        } else {
          console.warn('Error cargando listado de personal:', listErr);
        }
      }

      initFCMClient(cuenta.uid).catch((err) => {
        console.warn('FCM client init diferido:', err);
      });

      return { status: 'ok', cuenta };
    } catch (error) {
      if (isQuotaExceededError(error)) {
        console.warn('Cuota diaria de Firestore alcanzada en loadUserData:', error);
        setAuthError(QUOTA_EXCEEDED_USER_MSG);
        return { status: 'quota_exceeded', cuenta: null };
      }
      console.warn('Error cargando datos de usuario:', error);
      setAuthError(
        'No se pudo cargar tu sesión por un problema temporal de red o caché. Pulsa «Reintentar acceso» o «Reiniciar sesión limpia».'
      );
      return { status: 'error', cuenta: null };
    }
  };

  useEffect(() => {
    let isMounted = true;

    testConnection().catch(() => {});

    const safetyTimeout = setTimeout(() => {
      if (isMounted && !resolvedAuthCycleRef.current) {
        if (auth.currentUser) {
          setAuthError(
            'La conexión está tardando más de lo habitual. Pulsa «Reintentar acceso» o «Reiniciar sesión limpia».'
          );
        }
        setLoading(false);
      }
    }, 12000);

    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      try {
        if (user) {
          setFirebaseUser(user);
          // Evitar carrera entre signIn/createUser + claimAuthLinkAtomically y onAuthStateChanged
          if (manualAuthInProgressRef.current) {
            resolvedAuthCycleRef.current = true;
            return;
          }
          const result = await loadUserData(user);
          resolvedAuthCycleRef.current = true;
          if (result.status === 'unauthorized') {
            const isBootstrapOwner =
              !user.isAnonymous &&
              (user.email || '').trim().toLowerCase() === OWNER_ADMIN_EMAIL &&
              user.emailVerified === true;
            if (!isBootstrapOwner) {
              setAuthError(
                user.email?.endsWith('@portal.es')
                  ? 'No se encontró un perfil activo vinculado a esta sesión (o fue restablecido). Inicia sesión de nuevo con tu usuario+rol y contraseña.'
                  : 'Esta cuenta no está autorizada para acceder al portal.'
              );
              purgeCachedLocalStorage();
              clearCuentasCache();
              await fbSignOut(auth).catch(() => {});
              setFirebaseUser(null);
            }
          }
        } else {
          resolvedAuthCycleRef.current = true;
          setFirebaseUser(null);
          setCurrentCuenta(null);
          setCurrentPersona(null);
          setPreviewPersona(null);
          setPersonas([]);
        }
      } catch (err) {
        console.warn('Error en auth state listener:', err);
      } finally {
        clearTimeout(safetyTimeout);
        if (isMounted) {
          setLoading(false);
        }
      }
    });

    return () => {
      isMounted = false;
      unsubscribe();
      clearTimeout(safetyTimeout);
    };
  }, []);

  const loginWithGoogle = async () => {
    manualAuthInProgressRef.current = true;
    try {
      setLoading(true);
      setAuthError(null);
      const provider = new GoogleAuthProvider();
      const cred = await signInWithPopup(auth, provider);
      const result = await loadUserData(cred.user);
      if (result.status === 'quota_exceeded') {
        setFirebaseUser(cred.user);
        setAuthError(QUOTA_EXCEEDED_USER_MSG);
        return { success: false, message: QUOTA_EXCEEDED_USER_MSG };
      }
      if (!result.cuenta) {
        await fbSignOut(auth);
        setFirebaseUser(null);
        const msg = 'Tu cuenta de Google no está autorizada para acceder como Administrador.';
        setAuthError(msg);
        return { success: false, message: msg };
      }
      setFirebaseUser(cred.user);
      return { success: true };
    } catch (err: any) {
      if (err?.code === 'auth/popup-closed-by-user' || err?.code === 'auth/cancelled-popup-request') {
        return { success: false, message: 'Inicio de sesión cancelado por el usuario.' };
      }
      if (err?.code === 'auth/unauthorized-domain') {
        const host = typeof window !== 'undefined' ? window.location.hostname : 'este dominio';
        const msg = `El dominio actual (${host}) no está autorizado en Firebase Authentication. Añádelo en Firebase Console → Authentication → Configuración → Dominios autorizados.`;
        setAuthError(msg);
        return { success: false, message: msg };
      }
      if (err?.code === 'auth/popup-blocked') {
        const msg = 'El navegador bloqueó la ventana emergente de Google. Permite ventanas emergentes para este sitio o abre la vista previa en una pestaña independiente.';
        setAuthError(msg);
        return { success: false, message: msg };
      }
      console.error('Error al iniciar sesión con Google:', err);
      const msg = err?.message || 'Error con autenticación de Google';
      setAuthError(msg);
      return { success: false, message: msg };
    } finally {
      manualAuthInProgressRef.current = false;
      setLoading(false);
    }
  };

  const loginWithCredentials = async (identificador: string, pass: string) => {
    manualAuthInProgressRef.current = true;
    try {
      setAuthError(null);
      const res = await autenticarUsuarioPorCredenciales(identificador, pass);
      if (!res.success || !res.cuenta) {
        return { success: false, message: res.error || 'Credenciales inválidas.' };
      }
      if (auth.currentUser) {
        setFirebaseUser(auth.currentUser);
        const loadRes = await loadUserData(auth.currentUser);
        if (loadRes.status === 'error' || loadRes.status === 'unauthorized') {
          return {
            success: false,
            message:
              'Acceso verificado pero no se pudo descargar tu perfil. Pulsa «Reintentar acceso» o «Reiniciar sesión limpia».',
          };
        }
      }
      return { success: true, cuenta: res.cuenta };
    } catch (err: any) {
      return { success: false, message: err?.message || 'Error al iniciar sesión.' };
    } finally {
      manualAuthInProgressRef.current = false;
    }
  };

  const verComoUsuario = async (persona: Persona) => {
    if (currentCuenta?.rol !== 'ADMIN' || !currentCuenta.activo) return;
    setPreviewPersona(persona);
    const tipoServicio = persona.tipoServicio || (persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
    const fullUnitList = await getPersonas({ activoOnly: true, tipoServicio });
    const maskedList = (fullUnitList || []).map((p) =>
      sanitizePersonaForUser(p, persona.id, false)
    );
    setPersonas(maskedList);
  };

  const volverModoAdmin = async () => {
    setPreviewPersona(null);
    if (currentCuenta?.rol === 'ADMIN') {
      const fullList = await getPersonas({ activoOnly: true, forceRefresh: true });
      setPersonas(fullList);
    }
  };

  const logout = async () => {
    setLoading(true);
    try {
      if (currentCuenta?.uid) {
        await desregistrarDispositivoFCM(currentCuenta.uid);
      }
      purgeCachedLocalStorage();
      clearPersonasCache();
      clearCuentasCache();
      clearCuadrantesCache();
      clearCambiosCache();
      clearAusenciasUSCache();
      clearNotificacionesCache();
      clearPatrullasCache();
      clearIncidenciasCache();
      clearAuditLogsCache();
      if (typeof window !== 'undefined') {
        window.location.hash = '';
      }
      await fbSignOut(auth);
      setFirebaseUser(null);
      setCurrentCuenta(null);
      setCurrentPersona(null);
      setPreviewPersona(null);
      setPersonas([]);
      setAuthError(null);
    } catch (err) {
      console.error('Error al cerrar sesión:', err);
    } finally {
      setLoading(false);
    }
  };

  const refreshUserData = async () => {
    if (auth.currentUser) {
      setLoading(true);
      try {
        await loadUserData(auth.currentUser, { forceRefresh: true });
      } finally {
        setLoading(false);
      }
    }
  };

  const resetSessionAndReload = async () => {
    await logout();
  };

  const refreshPersonas = async (options?: { forceRefresh?: boolean }) => {
    const forceRefresh = Boolean(options?.forceRefresh);
    try {
      if (previewPersona && currentCuenta?.rol === 'ADMIN') {
        const tipoServicio =
          previewPersona.tipoServicio || (previewPersona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA');
        const fullUnitList = await getPersonas({ activoOnly: true, tipoServicio, forceRefresh });
        const maskedList = (fullUnitList || []).map((p) =>
          sanitizePersonaForUser(p, previewPersona.id, false)
        );
        setPersonas(maskedList);
        return;
      }

      const isAdminUser = currentCuenta?.rol === 'ADMIN';
      const userTipoServicio = currentCuenta?.tipoServicio || currentPersona?.tipoServicio || 'GUARDIA';
      const personList = isAdminUser
        ? await getPersonas({ activoOnly: true, forceRefresh })
        : await getPersonasPublicas(currentCuenta?.personaId, false, userTipoServicio, forceRefresh);
      setPersonas(personList || []);
    } catch (err) {
      console.warn('Error refrescando personas:', err);
    }
  };

  const rol = currentCuenta?.rol || null;
  const isAdmin = currentCuenta?.rol === 'ADMIN' && currentCuenta?.activo === true;
  const isUsuario = currentCuenta?.rol === 'USUARIO' && currentCuenta?.activo === true;
  const isAdminPreviewMode = isAdmin && previewPersona !== null;
  const effectivePersona = isAdminPreviewMode ? previewPersona : currentPersona;

  return (
    <AuthContext.Provider
      value={{
        firebaseUser,
        currentCuenta,
        currentPersona: effectivePersona,
        personas,
        rol,
        isAdmin,
        isUsuario,
        isAdminPreviewMode,
        loading,
        authError,
        clearAuthError: () => setAuthError(null),
        loginWithGoogle,
        loginWithCredentials,
        verComoUsuario,
        volverModoAdmin,
        logout,
        refreshUserData,
        refreshPersonas,
        resetSessionAndReload,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth debe usarse dentro de un AuthProvider');
  }
  return context;
};
