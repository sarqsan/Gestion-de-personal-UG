import {
  collection,
  doc,
  getDocs,
  limit,
  orderBy,
  query,
  runTransaction,
  writeBatch,
} from 'firebase/firestore';
import { db, FIREBASE_RUNTIME_ENV } from '../firebase/config';
import { Empleo, Persona } from '../types';
import {
  EstadoPatrulla,
  HoraPatrulla,
  Patrulla,
  TipoJornadaPatrulla,
} from '../types/patrullaTypes';
import { sanitizeForFirestore } from '../utils/firestoreSanitizer';
import { registrarAuditLog } from './auditService';
import {
  getHorarioPorSecuencial,
  getPatrullas,
  getPatrullasCacheSnapshot,
  getUltimoSecuencialCache,
  obtenerSiguienteNumeroSecuencial,
  puedeGestionarPatrullas,
  registrarAuditoriaPatrulla,
  syncImportedPatrullasState,
} from './patrullaService';

export const PATRULLAS_EXPORT_FORMAT = 'PATRULLAS_EXPORT_V1';
export const PATRULLAS_EXPORT_VERSION = '1.0';
const MAX_JSON_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_PATRULLAS_IMPORT = 5000;
const PATRULLAS_COLLECTION = 'patrullas';
const PATRULLAS_CONFIG_COLLECTION = 'patrullas_config';
const SECUENCIAL_DOC_ID = 'secuencial_counter';

export type ModoImportacionPatrullas = 'OMITIR_EXISTENTES' | 'ACTUALIZAR_EXISTENTES';

export interface PatrullasExportPayload {
  formato: typeof PATRULLAS_EXPORT_FORMAT;
  version: typeof PATRULLAS_EXPORT_VERSION;
  exportadoEn: string;
  aplicacion: string;
  totalPatrullas: number;
  ultimoNumeroSecuencial: number;
  patrullas: Patrulla[];
}

export interface AnalisisImportacionPatrullas {
  valido: boolean;
  formatoDetectado:
    | 'PATRULLAS_EXPORT_V1'
    | 'RESPALDO_OPERATIVO'
    | 'LISTA_JSON'
    | 'DESCONOCIDO';
  patrullasValidas: Patrulla[];
  errores: string[];
  advertencias: string[];
  resumen: {
    totalEnArchivo: number;
    nuevasPorId: number;
    existentesPorId: number;
    conflictosSecuencialOtroId: number;
    personasReasignadasPorNombre: number;
    personasSinCoincidenciaLocal: string[];
    secuencialMin: number | null;
    secuencialMax: number | null;
    fechaMin: string | null;
    fechaMax: string | null;
    ultimoSecuencialSugerido: number;
  };
}

export interface ResultadoImportacionPatrullas {
  importadas: number;
  actualizadas: number;
  omitidas: number;
  totalProcesadas: number;
  nuevoUltimoSecuencial: number;
  personasReasignadasPorNombre: number;
  persistidoEnFirestore: boolean;
  advertencias: string[];
}

const ESTADOS_VALIDOS = new Set<EstadoPatrulla>([
  'PROGRAMADA',
  'REALIZADA',
  'SUSTITUIDA',
  'CANCELADA',
]);

const HORAS_VALIDAS = new Set<HoraPatrulla>(['10:00', '11:00', '17:00', '18:00']);

const normalizarTexto = (val: unknown, maxLen: number): string => {
  if (typeof val !== 'string') return '';
  return val.trim().slice(0, maxLen);
};

const normalizarClaveNombre = (nombre: string): string => {
  return nombre
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/\s+/g, ' ')
    .toUpperCase();
};

const esFechaIsoValida = (fecha: string): boolean => {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return false;
  const [y, m, d] = fecha.split('-').map((n) => Number.parseInt(n, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  return (
    dt.getUTCFullYear() === y &&
    dt.getUTCMonth() === m - 1 &&
    dt.getUTCDate() === d
  );
};

const normalizarEmpleo = (raw: unknown): Empleo | null => {
  if (typeof raw !== 'string') return null;
  const clean = raw.trim().toUpperCase().replace(/\s+/g, ' ');
  if (clean === 'ROL 1' || clean === 'ROL1') return 'ROL 1';
  if (clean === 'ROL 2' || clean === 'ROL2') return 'ROL 2';
  return null;
};

const normalizarTipoJornada = (
  raw: unknown,
  hora: HoraPatrulla
): TipoJornadaPatrulla => {
  if (typeof raw === 'string') {
    const clean = raw.trim().toUpperCase();
    if (clean === 'DÍA' || clean === 'DIA') return 'DÍA';
    if (clean === 'NOCHE') return 'NOCHE';
  }
  return hora === '10:00' || hora === '11:00' ? 'DÍA' : 'NOCHE';
};

const esDocIdSeguro = (id: string): boolean => {
  if (!id || id.length > 120) return false;
  if (id.includes('/') || id.includes('..') || /[\x00-\x1F\x7F]/.test(id)) return false;
  return true;
};

const sanitizarPatrullaParaExportar = (p: Patrulla): Patrulla => {
  const clean: Patrulla = {
    id: p.id,
    numeroSecuencial: p.numeroSecuencial,
    fecha: p.fecha,
    hora: p.hora,
    tipoJornada: p.tipoJornada,
    horasComputables: 0,
    personaId: p.personaId,
    personaNombre: p.personaNombre,
    personaEmpleo: p.personaEmpleo,
    estado: p.estado,
    origenAsignacion: p.origenAsignacion || 'MANUAL_ADMIN',
    creadoPorUid: p.creadoPorUid || 'admin-system',
    creadoPorNombre: p.creadoPorNombre || 'Administrador',
    fechaCreacion: p.fechaCreacion || new Date().toISOString(),
  };

  if (p.cuadranteId) clean.cuadranteId = p.cuadranteId;
  if (p.servicioId) clean.servicioId = p.servicioId;
  if (p.personaOriginalId) clean.personaOriginalId = p.personaOriginalId;
  if (p.personaOriginalNombre) clean.personaOriginalNombre = p.personaOriginalNombre;
  if (p.personaOriginalEmpleo) clean.personaOriginalEmpleo = p.personaOriginalEmpleo;
  if (p.personaSustitutaId) clean.personaSustitutaId = p.personaSustitutaId;
  if (p.personaSustitutaNombre) clean.personaSustitutaNombre = p.personaSustitutaNombre;
  if (p.motivoSustitucion) clean.motivoSustitucion = p.motivoSustitucion;
  if (p.fechaModificacion) clean.fechaModificacion = p.fechaModificacion;
  if (p.modificadoPorUid) clean.modificadoPorUid = p.modificadoPorUid;
  if (p.modificadoPorNombre) clean.modificadoPorNombre = p.modificadoPorNombre;
  if (p.observaciones) clean.observaciones = p.observaciones;

  return clean;
};

const verificarPermisoAdminPatrullas = (
  cuenta?: any,
  adminInfo?: { uid?: string; nombre?: string; rol?: string }
) => {
  const autorizado =
    cuenta?.rol === 'ADMIN' ||
    puedeGestionarPatrullas(cuenta) ||
    adminInfo?.rol === 'ADMIN' ||
    adminInfo?.rol === 'ADMINISTRADOR_PATRULLAS';
  if (!autorizado) {
    throw new Error(
      'Acceso denegado: Solo los administradores pueden exportar o importar patrullas.'
    );
  }
};

/**
 * Construye el objeto JSON portátil oficial para exportar todas las patrullas.
 */
export const generarPayloadExportacionPatrullas = (
  patrullas: Patrulla[],
  ultimoSecuencialActual = 0,
  aplicacion = 'Gestión de Personal y Cuadrante'
): PatrullasExportPayload => {
  const ordenadas = [...patrullas]
    .map(sanitizarPatrullaParaExportar)
    .sort((a, b) => a.numeroSecuencial - b.numeroSecuencial);

  const maxSecLista = ordenadas.reduce(
    (max, p) => Math.max(max, p.numeroSecuencial || 0),
    0
  );

  return {
    formato: PATRULLAS_EXPORT_FORMAT,
    version: PATRULLAS_EXPORT_VERSION,
    exportadoEn: new Date().toISOString(),
    aplicacion,
    totalPatrullas: ordenadas.length,
    ultimoNumeroSecuencial: Math.max(ultimoSecuencialActual || 0, maxSecLista),
    patrullas: ordenadas,
  };
};

/**
 * Exporta todas las patrullas existentes en formato JSON compatible entre copias de la app.
 */
export const exportarPatrullasAJSON = async (params: {
  cuenta?: any;
  adminInfo?: { uid: string; nombre: string; rol?: string };
}): Promise<{
  payload: PatrullasExportPayload;
  jsonString: string;
  filename: string;
}> => {
  verificarPermisoAdminPatrullas(params.cuenta, params.adminInfo);

  const patrullas = await getPatrullas({ forceRefresh: true, maxDocs: 400 });
  let ultimoSecuencial = getUltimoSecuencialCache();
  try {
    const siguiente = await obtenerSiguienteNumeroSecuencial();
    ultimoSecuencial = Math.max(ultimoSecuencial, Math.max(0, siguiente - 1));
  } catch {
    // Fallback al máximo local calculado
  }

  const payload = generarPayloadExportacionPatrullas(patrullas, ultimoSecuencial);
  const jsonString = JSON.stringify(payload, null, 2);
  const fechaHoy = new Date().toISOString().split('T')[0];
  const filename = `patrullas_ug_${fechaHoy}.json`;

  if (params.adminInfo?.uid) {
    try {
      await registrarAuditLog({
        adminUid: params.adminInfo.uid,
        adminNombre: params.adminInfo.nombre || 'Administrador',
        accion: 'EXPORTAR_PATRULLAS',
        detalles: `Exportación JSON de ${payload.totalPatrullas} patrullas (último secuencial #${payload.ultimoNumeroSecuencial}).`,
      });
    } catch {
      // No bloquear la exportación por fallo en auditoría diferida
    }
  }

  return { payload, jsonString, filename };
};

/**
 * Descarga un archivo JSON en el navegador sin usar window.open.
 */
export const descargarArchivoJSON = (jsonString: string, filename: string): void => {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') {
    throw new Error('La descarga de archivos solo está disponible en el navegador.');
  }
  const blob = new Blob([jsonString], { type: 'application/json;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  anchor.style.display = 'none';
  document.body.appendChild(anchor);
  anchor.click();
  document.body.removeChild(anchor);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
};

/**
 * Analiza y valida un texto JSON de patrullas antes de aplicarlo, permitiendo
 * previsualizar coincidencias de personal, duplicados y rango secuencial.
 */
export const analizarArchivoImportacionPatrullas = (
  rawText: string,
  options?: {
    personasDestino?: Persona[];
    patrullasExistentes?: Patrulla[];
  }
): AnalisisImportacionPatrullas => {
  const errores: string[] = [];
  const advertencias: string[] = [];
  const vacioResumen = {
    totalEnArchivo: 0,
    nuevasPorId: 0,
    existentesPorId: 0,
    conflictosSecuencialOtroId: 0,
    personasReasignadasPorNombre: 0,
    personasSinCoincidenciaLocal: [] as string[],
    secuencialMin: null as number | null,
    secuencialMax: null as number | null,
    fechaMin: null as string | null,
    fechaMax: null as string | null,
    ultimoSecuencialSugerido: 0,
  };

  if (typeof rawText !== 'string' || !rawText.trim()) {
    return {
      valido: false,
      formatoDetectado: 'DESCONOCIDO',
      patrullasValidas: [],
      errores: ['El contenido JSON está vacío. Selecciona un archivo .json o pega el texto exportado.'],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  if (rawText.length > MAX_JSON_BYTES) {
    return {
      valido: false,
      formatoDetectado: 'DESCONOCIDO',
      patrullasValidas: [],
      errores: ['El archivo supera el tamaño máximo permitido de 5 MB.'],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return {
      valido: false,
      formatoDetectado: 'DESCONOCIDO',
      patrullasValidas: [],
      errores: ['El archivo no contiene un JSON válido. Revisa que no esté truncado ni corrupto.'],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  let formatoDetectado: AnalisisImportacionPatrullas['formatoDetectado'] = 'DESCONOCIDO';
  let rawLista: any[] | null = null;
  let ultimoDeclarado = 0;

  if (Array.isArray(parsed)) {
    formatoDetectado = 'LISTA_JSON';
    rawLista = parsed;
  } else if (parsed && typeof parsed === 'object') {
    if (Array.isArray(parsed.patrullas)) {
      formatoDetectado =
        parsed.formato === PATRULLAS_EXPORT_FORMAT ? 'PATRULLAS_EXPORT_V1' : 'LISTA_JSON';
      rawLista = parsed.patrullas;
      if (typeof parsed.ultimoNumeroSecuencial === 'number' && Number.isFinite(parsed.ultimoNumeroSecuencial)) {
        ultimoDeclarado = Math.max(0, Math.floor(parsed.ultimoNumeroSecuencial));
      }
    } else if (parsed.datos && Array.isArray(parsed.datos.patrullas)) {
      formatoDetectado = 'RESPALDO_OPERATIVO';
      rawLista = parsed.datos.patrullas;
    }
  }

  if (!rawLista) {
    return {
      valido: false,
      formatoDetectado: 'DESCONOCIDO',
      patrullasValidas: [],
      errores: [
        'Formato no reconocido. Se esperaba un archivo exportado de patrullas (PATRULLAS_EXPORT_V1), una lista JSON de patrullas o un respaldo operativo con datos.patrullas.',
      ],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  if (rawLista.length === 0) {
    return {
      valido: false,
      formatoDetectado,
      patrullasValidas: [],
      errores: ['El archivo no contiene ninguna patrulla para importar.'],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  if (rawLista.length > MAX_PATRULLAS_IMPORT) {
    return {
      valido: false,
      formatoDetectado,
      patrullasValidas: [],
      errores: [`El archivo supera el límite de ${MAX_PATRULLAS_IMPORT} patrullas por importación.`],
      advertencias: [],
      resumen: vacioResumen,
    };
  }

  const personasDestino = options?.personasDestino || [];
  const personasPorId = new Map<string, Persona>();
  const personasPorNombre = new Map<string, Persona[]>();

  for (const p of personasDestino) {
    personasPorId.set(p.id, p);
    const key = normalizarClaveNombre(p.nombre);
    const list = personasPorNombre.get(key) || [];
    list.push(p);
    personasPorNombre.set(key, list);
  }

  const existentes = options?.patrullasExistentes || [];
  const existentesPorId = new Map<string, Patrulla>();
  const existentesPorSecuencial = new Map<number, Patrulla>();
  for (const ex of existentes) {
    existentesPorId.set(ex.id, ex);
    existentesPorSecuencial.set(ex.numeroSecuencial, ex);
  }

  const idsEnArchivo = new Set<string>();
  const secEnArchivo = new Set<number>();
  const patrullasValidas: Patrulla[] = [];
  const sinCoincidenciaSet = new Set<string>();

  let personasReasignadasPorNombre = 0;
  let nuevasPorId = 0;
  let existentesCount = 0;
  let conflictosSecuencialOtroId = 0;

  const resolverPersonaLocal = (
    rawId: string,
    rawNombre: string
  ): { personaId: string; personaNombre: string; reasignado: boolean; encontrada: boolean } => {
    if (personasDestino.length === 0) {
      return {
        personaId: rawId,
        personaNombre: rawNombre,
        reasignado: false,
        encontrada: true,
      };
    }

    const porId = rawId ? personasPorId.get(rawId) : undefined;
    if (porId) {
      return {
        personaId: porId.id,
        personaNombre: rawNombre || porId.nombre,
        reasignado: false,
        encontrada: true,
      };
    }

    const coincidencias = personasPorNombre.get(normalizarClaveNombre(rawNombre)) || [];
    if (coincidencias.length >= 1) {
      const preferida =
        coincidencias.find((c) => c.activo && c.grupo === 'U.G.') ||
        coincidencias.find((c) => c.activo) ||
        coincidencias[0];
      return {
        personaId: preferida.id,
        personaNombre: preferida.nombre,
        reasignado: true,
        encontrada: true,
      };
    }

    return {
      personaId: rawId,
      personaNombre: rawNombre,
      reasignado: false,
      encontrada: false,
    };
  };

  rawLista.forEach((raw, idx) => {
    const fila = idx + 1;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      errores.push(`Registro #${fila}: debe ser un objeto JSON válido.`);
      return;
    }

    const numeroSecuencial = Number(raw.numeroSecuencial);
    if (!Number.isInteger(numeroSecuencial) || numeroSecuencial <= 0) {
      errores.push(`Registro #${fila}: "numeroSecuencial" debe ser un entero positivo.`);
      return;
    }

    const fecha = normalizarTexto(raw.fecha, 20);
    if (!esFechaIsoValida(fecha)) {
      errores.push(`Registro #${fila} (Patrulla #${numeroSecuencial}): "fecha" inválida (use YYYY-MM-DD).`);
      return;
    }

    const personaNombre = normalizarTexto(raw.personaNombre, 150);
    if (!personaNombre) {
      errores.push(`Registro #${fila} (Patrulla #${numeroSecuencial}): falta "personaNombre".`);
      return;
    }

    const personaEmpleo = normalizarEmpleo(raw.personaEmpleo);
    if (!personaEmpleo) {
      errores.push(
        `Registro #${fila} (Patrulla #${numeroSecuencial}): "personaEmpleo" debe ser "ROL 1" o "ROL 2".`
      );
      return;
    }

    const estadoRaw = normalizarTexto(raw.estado, 30).toUpperCase() as EstadoPatrulla;
    if (!ESTADOS_VALIDOS.has(estadoRaw)) {
      errores.push(
        `Registro #${fila} (Patrulla #${numeroSecuencial}): "estado" inválido (${raw.estado}).`
      );
      return;
    }

    const rawId = normalizarTexto(raw.id, 120);
    const id = rawId || `patrulla-${numeroSecuencial.toString().padStart(5, '0')}`;
    if (!esDocIdSeguro(id)) {
      errores.push(`Registro #${fila} (Patrulla #${numeroSecuencial}): "id" contiene caracteres inválidos.`);
      return;
    }

    if (idsEnArchivo.has(id)) {
      errores.push(`Registro #${fila}: ID duplicado en el archivo ("${id}").`);
      return;
    }
    if (secEnArchivo.has(numeroSecuencial)) {
      errores.push(`Registro #${fila}: numeroSecuencial #${numeroSecuencial} duplicado en el archivo.`);
      return;
    }
    idsEnArchivo.add(id);
    secEnArchivo.add(numeroSecuencial);

    const horarioDefecto = getHorarioPorSecuencial(numeroSecuencial, fecha);
    const horaRaw = normalizarTexto(raw.hora, 10) as HoraPatrulla;
    const hora: HoraPatrulla = HORAS_VALIDAS.has(horaRaw) ? horaRaw : horarioDefecto.hora;
    const tipoJornada = normalizarTipoJornada(raw.tipoJornada, hora);

    const rawPersonaId = normalizarTexto(raw.personaId, 120) || `ext-${normalizarClaveNombre(personaNombre)}`;
    const resolucionTitular = resolverPersonaLocal(rawPersonaId, personaNombre);
    if (resolucionTitular.reasignado) {
      personasReasignadasPorNombre++;
    } else if (!resolucionTitular.encontrada) {
      sinCoincidenciaSet.add(personaNombre);
    }

    const origenAsignacion: Patrulla['origenAsignacion'] =
      raw.origenAsignacion === 'SISTEMA_AUTOMATICO' ? 'SISTEMA_AUTOMATICO' : 'MANUAL_ADMIN';

    const patrullaNormalizada: Patrulla = {
      id,
      numeroSecuencial,
      fecha,
      hora,
      tipoJornada,
      horasComputables: 0,
      personaId: resolucionTitular.personaId,
      personaNombre: resolucionTitular.personaNombre,
      personaEmpleo,
      estado: estadoRaw,
      origenAsignacion,
      creadoPorUid: normalizarTexto(raw.creadoPorUid, 120) || 'importacion-admin',
      creadoPorNombre: normalizarTexto(raw.creadoPorNombre, 150) || 'Importación Administrativa',
      fechaCreacion: normalizarTexto(raw.fechaCreacion, 64) || new Date().toISOString(),
    };

    const cuadranteId = normalizarTexto(raw.cuadranteId, 120);
    if (cuadranteId) patrullaNormalizada.cuadranteId = cuadranteId;
    const servicioId = normalizarTexto(raw.servicioId, 120);
    if (servicioId) patrullaNormalizada.servicioId = servicioId;

    const origNombre = normalizarTexto(raw.personaOriginalNombre, 150);
    const origId = normalizarTexto(raw.personaOriginalId, 120);
    if (origId || origNombre) {
      const resOrig = resolverPersonaLocal(origId, origNombre || raw.personaOriginalNombre || '');
      if (resOrig.personaId) patrullaNormalizada.personaOriginalId = resOrig.personaId;
      if (resOrig.personaNombre) patrullaNormalizada.personaOriginalNombre = resOrig.personaNombre;
    }
    const origEmpleo = normalizarEmpleo(raw.personaOriginalEmpleo);
    if (origEmpleo) patrullaNormalizada.personaOriginalEmpleo = origEmpleo;

    const sustNombre = normalizarTexto(raw.personaSustitutaNombre, 150);
    const sustId = normalizarTexto(raw.personaSustitutaId, 120);
    if (sustId || sustNombre) {
      const resSust = resolverPersonaLocal(sustId, sustNombre || raw.personaSustitutaNombre || '');
      if (resSust.personaId) patrullaNormalizada.personaSustitutaId = resSust.personaId;
      if (resSust.personaNombre) patrullaNormalizada.personaSustitutaNombre = resSust.personaNombre;
    }

    const motivoSust = normalizarTexto(raw.motivoSustitucion, 500);
    if (motivoSust) patrullaNormalizada.motivoSustitucion = motivoSust;
    const fechaMod = normalizarTexto(raw.fechaModificacion, 64);
    if (fechaMod) patrullaNormalizada.fechaModificacion = fechaMod;
    const modUid = normalizarTexto(raw.modificadoPorUid, 120);
    if (modUid) patrullaNormalizada.modificadoPorUid = modUid;
    const modNombre = normalizarTexto(raw.modificadoPorNombre, 150);
    if (modNombre) patrullaNormalizada.modificadoPorNombre = modNombre;
    const obs = normalizarTexto(raw.observaciones, 1000);
    if (obs) patrullaNormalizada.observaciones = obs;

    const exId = existentesPorId.get(id);
    const exSeq = existentesPorSecuencial.get(numeroSecuencial);
    if (exId) {
      existentesCount++;
    } else if (exSeq) {
      conflictosSecuencialOtroId++;
    } else {
      nuevasPorId++;
    }

    patrullasValidas.push(patrullaNormalizada);
  });

  if (personasReasignadasPorNombre > 0) {
    advertencias.push(
      `${personasReasignadasPorNombre} asignación(es) se han vinculado automáticamente por apellido/nombre al personal de esta aplicación.`
    );
  }
  if (sinCoincidenciaSet.size > 0) {
    advertencias.push(
      `Personal sin ficha local coincidente (${Array.from(sinCoincidenciaSet).join(', ')}): se conservará su nombre e identificador exportados para mantener el historial.`
    );
  }
  if (conflictosSecuencialOtroId > 0) {
    advertencias.push(
      `${conflictosSecuencialOtroId} patrulla(s) comparten el mismo número secuencial que un registro ya existente con distinto ID.`
    );
  }

  patrullasValidas.sort((a, b) => a.numeroSecuencial - b.numeroSecuencial);

  const secMin = patrullasValidas.length > 0 ? patrullasValidas[0].numeroSecuencial : null;
  const secMax =
    patrullasValidas.length > 0
      ? patrullasValidas[patrullasValidas.length - 1].numeroSecuencial
      : null;

  const fechasOrdenadas = patrullasValidas.map((p) => p.fecha).sort();
  const maxExistente = existentes.reduce((m, p) => Math.max(m, p.numeroSecuencial || 0), 0);

  return {
    valido: errores.length === 0 && patrullasValidas.length > 0,
    formatoDetectado,
    patrullasValidas,
    errores,
    advertencias,
    resumen: {
      totalEnArchivo: rawLista.length,
      nuevasPorId,
      existentesPorId: existentesCount,
      conflictosSecuencialOtroId,
      personasReasignadasPorNombre,
      personasSinCoincidenciaLocal: Array.from(sinCoincidenciaSet),
      secuencialMin: secMin,
      secuencialMax: secMax,
      fechaMin: fechasOrdenadas[0] || null,
      fechaMax: fechasOrdenadas[fechasOrdenadas.length - 1] || null,
      ultimoSecuencialSugerido: Math.max(ultimoDeclarado, secMax || 0, maxExistente),
    },
  };
};

/**
 * Importa patrullas desde un JSON exportado, respetando la unicidad secuencial,
 * actualizando el contador atómico (sin retroceder nunca) y persistiendo en Firestore.
 */
export const importarPatrullasDesdeJSON = async (params: {
  rawText: string;
  modo: ModoImportacionPatrullas;
  personasDestino: Persona[];
  cuenta?: any;
  adminInfo: { uid: string; nombre: string; rol?: string };
}): Promise<ResultadoImportacionPatrullas> => {
  verificarPermisoAdminPatrullas(params.cuenta, params.adminInfo);

  // Obtener estado actual de patrullas
  const existentes = await getPatrullas({ forceRefresh: true, maxDocs: 400 }).catch(() =>
    getPatrullasCacheSnapshot()
  );

  const analisis = analizarArchivoImportacionPatrullas(params.rawText, {
    personasDestino: params.personasDestino,
    patrullasExistentes: existentes,
  });

  if (!analisis.valido) {
    throw new Error(analisis.errores.join('\n'));
  }

  const mapaExistentesPorId = new Map<string, Patrulla>();
  const mapaExistentesPorSeq = new Map<number, Patrulla>();
  for (const ex of existentes) {
    mapaExistentesPorId.set(ex.id, ex);
    mapaExistentesPorSeq.set(ex.numeroSecuencial, ex);
  }

  const paraEscribir: Patrulla[] = [];
  let importadas = 0;
  let actualizadas = 0;
  let omitidas = 0;

  for (const pat of analisis.patrullasValidas) {
    const matchId = mapaExistentesPorId.get(pat.id);
    const matchSeq = mapaExistentesPorSeq.get(pat.numeroSecuencial);

    if (matchId) {
      if (params.modo === 'ACTUALIZAR_EXISTENTES') {
        paraEscribir.push(pat);
        actualizadas++;
      } else {
        omitidas++;
      }
      continue;
    }

    if (matchSeq) {
      if (params.modo === 'ACTUALIZAR_EXISTENTES') {
        paraEscribir.push({ ...pat, id: matchSeq.id });
        actualizadas++;
      } else {
        omitidas++;
      }
      continue;
    }

    paraEscribir.push(pat);
    importadas++;
  }

  const maxExistenteSeq = existentes.reduce((m, p) => Math.max(m, p.numeroSecuencial || 0), 0);
  const maxCacheSeq = getUltimoSecuencialCache();
  const maxImportadoSeq = paraEscribir.reduce(
    (m, p) => Math.max(m, p.numeroSecuencial || 0),
    0
  );
  const nuevoUltimoSecuencial = Math.max(
    maxExistenteSeq,
    maxCacheSeq,
    maxImportadoSeq,
    analisis.resumen.ultimoSecuencialSugerido
  );

  let persistidoEnFirestore = false;

  if (!FIREBASE_RUNTIME_ENV.blockWrites && paraEscribir.length > 0) {
    const CHUNK = 400;
    for (let i = 0; i < paraEscribir.length; i += CHUNK) {
      const slice = paraEscribir.slice(i, i + CHUNK);
      const batch = writeBatch(db);
      for (const pat of slice) {
        const ref = doc(db, PATRULLAS_COLLECTION, pat.id);
        batch.set(ref, sanitizeForFirestore(pat), { merge: true });
      }
      await batch.commit();
    }

    // Actualizar contador atómico sin retroceder jamás
    const configDocRef = doc(db, PATRULLAS_CONFIG_COLLECTION, SECUENCIAL_DOC_ID);
    let maxEnDb = maxExistenteSeq;
    try {
      const qMax = query(
        collection(db, PATRULLAS_COLLECTION),
        orderBy('numeroSecuencial', 'desc'),
        limit(1)
      );
      const snapMax = await getDocs(qMax);
      if (!snapMax.empty) {
        maxEnDb = Math.max(maxEnDb, snapMax.docs[0].data()?.numeroSecuencial || 0);
      }
    } catch {
      // Continuar con el cálculo local
    }

    await runTransaction(db, async (tx) => {
      const snap = await tx.get(configDocRef);
      const valActual = snap.exists() ? snap.data()?.ultimoSecuencial || 0 : 0;
      const objetivo = Math.max(valActual, maxEnDb, nuevoUltimoSecuencial);
      tx.set(
        configDocRef,
        {
          ultimoSecuencial: objetivo,
          fechaActualizacion: new Date().toISOString(),
        },
        { merge: true }
      );
    });

    persistidoEnFirestore = true;
  }

  // Combinar resultado en memoria L1 y localStorage L2
  const mapaFinal = new Map<string, Patrulla>();
  for (const ex of existentes) {
    mapaFinal.set(ex.id, ex);
  }
  for (const pat of paraEscribir) {
    mapaFinal.set(pat.id, pat);
  }
  const listaFinal = Array.from(mapaFinal.values()).sort(
    (a, b) => a.numeroSecuencial - b.numeroSecuencial
  );
  syncImportedPatrullasState(listaFinal, nuevoUltimoSecuencial);

  // Auditoría de importación (mejor esfuerzo)
  const detallesAudit = `Importación JSON de patrullas (${params.modo}): ${importadas} nuevas, ${actualizadas} actualizadas, ${omitidas} omitidas. Último secuencial: #${nuevoUltimoSecuencial}.${!persistidoEnFirestore ? ' [Aplicado en sesión local; escritura Firestore bloqueada en entorno no productivo]' : ''}`;

  try {
    await registrarAuditoriaPatrulla({
      patrullaId: paraEscribir[0]?.id || 'lote-importacion',
      numeroSecuencial: maxImportadoSeq || nuevoUltimoSecuencial,
      accion: 'IMPORTACION',
      usuarioUid: params.adminInfo.uid,
      usuarioNombre: params.adminInfo.nombre,
      detalles: detallesAudit,
    });
  } catch {
    // Diferido si entorno no productivo
  }

  try {
    await registrarAuditLog({
      adminUid: params.adminInfo.uid,
      adminNombre: params.adminInfo.nombre,
      accion: 'IMPORTAR_PATRULLAS',
      detalles: detallesAudit,
    });
  } catch {
    // Diferido si entorno no productivo
  }

  return {
    importadas,
    actualizadas,
    omitidas,
    totalProcesadas: analisis.patrullasValidas.length,
    nuevoUltimoSecuencial,
    personasReasignadasPorNombre: analisis.resumen.personasReasignadasPorNombre,
    persistidoEnFirestore,
    advertencias: analisis.advertencias,
  };
};
