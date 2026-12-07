const mockStorage: Record<string, string> = {};

(global as any).localStorage = {
  getItem: (key: string) => mockStorage[key] || null,
  setItem: (key: string, val: string) => {
    mockStorage[key] = val;
  },
  removeItem: (key: string) => {
    delete mockStorage[key];
  },
  clear: () => {
    Object.keys(mockStorage).forEach((k) => delete mockStorage[k]);
  },
};

(global as any).window = {
  localStorage: (global as any).localStorage,
  dispatchEvent: () => true,
};

import { Persona } from '../src/types';
import { Patrulla } from '../src/types/patrullaTypes';
import {
  clearMemoryPatrullasTest,
  getPatrullasCacheSnapshot,
  getUltimoSecuencialCache,
  setMemoryPatrullasTest,
} from '../src/services/patrullaService';
import {
  PATRULLAS_EXPORT_FORMAT,
  analizarArchivoImportacionPatrullas,
  exportarPatrullasAJSON,
  generarPayloadExportacionPatrullas,
  importarPatrullasDesdeJSON,
} from '../src/services/patrullaExportImportService';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, mensaje: string) {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  PASS: ${mensaje}`);
  } else {
    failedTests++;
    console.error(`  FAIL: ${mensaje}`);
  }
}

const adminCuenta = { uid: 'admin-1', nombre: 'Arquero', rol: 'ADMIN' };
const userCuenta = { uid: 'user-1', nombre: 'Garcia', rol: 'USUARIO' };

const personasDestino: Persona[] = [
  {
    id: 'destino-garcia',
    nombre: 'GARCÍA',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    telefono: '600111222',
    fechaCreacion: '2026-01-01',
    fechaActualizacion: '2026-01-01',
  },
  {
    id: 'destino-lopez',
    nombre: 'LÓPEZ',
    empleo: 'ROL 2',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    activo: true,
    telefono: '600333444',
    fechaCreacion: '2026-01-01',
    fechaActualizacion: '2026-01-01',
  },
];

const patrullasOrigen: Patrulla[] = [
  {
    id: 'patrulla-00001',
    numeroSecuencial: 1,
    fecha: '2026-12-06',
    hora: '10:00',
    tipoJornada: 'DÍA',
    horasComputables: 0,
    personaId: 'origen-id-garcia',
    personaNombre: 'Garcia',
    personaEmpleo: 'ROL 2',
    estado: 'REALIZADA',
    origenAsignacion: 'SISTEMA_AUTOMATICO',
    creadoPorUid: 'admin-orig',
    creadoPorNombre: 'Admin Origen',
    fechaCreacion: '2026-12-01T10:00:00.000Z',
  },
  {
    id: 'patrulla-00002',
    numeroSecuencial: 2,
    fecha: '2026-12-07',
    hora: '17:00',
    tipoJornada: 'NOCHE',
    horasComputables: 0,
    personaId: 'origen-id-lopez',
    personaNombre: 'Lopez',
    personaEmpleo: 'ROL 2',
    estado: 'SUSTITUIDA',
    origenAsignacion: 'MANUAL_ADMIN',
    creadoPorUid: 'admin-orig',
    creadoPorNombre: 'Admin Origen',
    fechaCreacion: '2026-12-01T11:00:00.000Z',
    personaOriginalId: 'origen-id-garcia',
    personaOriginalNombre: 'Garcia',
    personaOriginalEmpleo: 'ROL 2',
    personaSustitutaId: 'origen-id-lopez',
    personaSustitutaNombre: 'Lopez',
    motivoSustitucion: 'Cambio operativo',
  },
];

async function run() {
  console.log('\n=== TESTS EXPORTADOR / IMPORTADOR DE PATRULLAS (JSON) ===');

  clearMemoryPatrullasTest();
  setMemoryPatrullasTest(patrullasOrigen);

  // 1. Control de acceso en exportación
  let rechazoExportUsuario = false;
  try {
    await exportarPatrullasAJSON({
      cuenta: userCuenta,
      adminInfo: { uid: userCuenta.uid, nombre: userCuenta.nombre, rol: 'USUARIO' },
    });
  } catch {
    rechazoExportUsuario = true;
  }
  assert(rechazoExportUsuario, 'Rechaza la exportación si el usuario no es ADMIN');

  // 2. Exportación válida por ADMIN
  const exportado = await exportarPatrullasAJSON({
    cuenta: adminCuenta,
    adminInfo: { uid: adminCuenta.uid, nombre: adminCuenta.nombre, rol: 'ADMIN' },
  });
  assert(exportado.payload.formato === PATRULLAS_EXPORT_FORMAT, 'Incluye formato oficial PATRULLAS_EXPORT_V1');
  assert(exportado.payload.totalPatrullas === 2, 'Exporta las 2 patrullas existentes');
  assert(exportado.payload.ultimoNumeroSecuencial === 2, 'Calcula ultimoNumeroSecuencial=2');
  assert(exportado.filename.endsWith('.json'), 'Genera nombre de archivo .json');

  // 3. Análisis en app destino con remapeo automático por apellido/nombre (sin tildes / case-insensitive)
  clearMemoryPatrullasTest();
  const analisisDestino = analizarArchivoImportacionPatrullas(exportado.jsonString, {
    personasDestino,
    patrullasExistentes: [],
  });
  assert(analisisDestino.valido, 'Valida correctamente el JSON exportado');
  assert(analisisDestino.formatoDetectado === 'PATRULLAS_EXPORT_V1', 'Detecta formato PATRULLAS_EXPORT_V1');
  assert(analisisDestino.resumen.personasReasignadasPorNombre === 2, 'Empareja por nombre/apellido las 2 patrullas cuando los personaId difieren');
  assert(analisisDestino.patrullasValidas[0].personaId === 'destino-garcia', 'Reasigna personaId al ID local de GARCÍA');
  assert(analisisDestino.patrullasValidas[1].personaOriginalId === 'destino-garcia', 'Reasigna personaOriginalId en sustituciones');

  // 4. Importación en app destino (modo OMITIR_EXISTENTES)
  let rechazoImportUsuario = false;
  try {
    await importarPatrullasDesdeJSON({
      rawText: exportado.jsonString,
      modo: 'OMITIR_EXISTENTES',
      personasDestino,
      cuenta: userCuenta,
      adminInfo: { uid: userCuenta.uid, nombre: userCuenta.nombre, rol: 'USUARIO' },
    });
  } catch {
    rechazoImportUsuario = true;
  }
  assert(rechazoImportUsuario, 'Rechaza la importación si la cuenta no es ADMIN');

  const resImport1 = await importarPatrullasDesdeJSON({
    rawText: exportado.jsonString,
    modo: 'OMITIR_EXISTENTES',
    personasDestino,
    cuenta: adminCuenta,
    adminInfo: { uid: adminCuenta.uid, nombre: adminCuenta.nombre, rol: 'ADMIN' },
  });
  assert(resImport1.importadas === 2 && resImport1.omitidas === 0, 'Importa las 2 patrullas nuevas en destino');
  assert(resImport1.nuevoUltimoSecuencial === 2, 'Actualiza contador secuencial hasta #2');
  assert(getPatrullasCacheSnapshot().length === 2, 'Cache en memoria refleja las 2 patrullas importadas');
  assert(getUltimoSecuencialCache() === 2, 'Contador en cache actualizado a 2');

  // 5. Reimportación idempotente (OMITIR_EXISTENTES)
  const resImport2 = await importarPatrullasDesdeJSON({
    rawText: exportado.jsonString,
    modo: 'OMITIR_EXISTENTES',
    personasDestino,
    cuenta: adminCuenta,
    adminInfo: { uid: adminCuenta.uid, nombre: adminCuenta.nombre, rol: 'ADMIN' },
  });
  assert(resImport2.importadas === 0 && resImport2.omitidas === 2, 'En segunda importación OMITIR_EXISTENTES omite duplicados');

  // 6. Compatibilidad con array JSON puro y RespaldoOperativo
  const rawArrayJson = JSON.stringify([
    {
      numeroSecuencial: 5,
      fecha: '2026-12-10',
      personaNombre: 'GARCÍA',
      personaEmpleo: 'ROL 2',
      estado: 'PROGRAMADA',
    },
  ]);
  const resArray = await importarPatrullasDesdeJSON({
    rawText: rawArrayJson,
    modo: 'OMITIR_EXISTENTES',
    personasDestino,
    cuenta: adminCuenta,
    adminInfo: { uid: adminCuenta.uid, nombre: adminCuenta.nombre, rol: 'ADMIN' },
  });
  assert(resArray.importadas === 1 && resArray.nuevoUltimoSecuencial === 5, 'Acepta lista JSON plana y avanza contador a #5');

  const backupShapeJson = JSON.stringify({
    id: 'BKP-MANUAL-GUARDIA-1',
    datos: {
      patrullas: [
        {
          id: 'patrulla-00003',
          numeroSecuencial: 3,
          fecha: '2026-12-08',
          hora: '11:00',
          tipoJornada: 'DÍA',
          horasComputables: 0,
          personaId: 'destino-lopez',
          personaNombre: 'LÓPEZ',
          personaEmpleo: 'ROL 2',
          estado: 'PROGRAMADA',
          origenAsignacion: 'MANUAL_ADMIN',
          creadoPorUid: 'admin-1',
          creadoPorNombre: 'Arquero',
          fechaCreacion: '2026-12-01T12:00:00.000Z',
        },
      ],
    },
  });
  const analisisBackup = analizarArchivoImportacionPatrullas(backupShapeJson, {
    personasDestino,
    patrullasExistentes: getPatrullasCacheSnapshot(),
  });
  assert(analisisBackup.valido && analisisBackup.formatoDetectado === 'RESPALDO_OPERATIVO', 'Acepta formato RespaldoOperativo (datos.patrullas)');

  const resBackupImport = await importarPatrullasDesdeJSON({
    rawText: backupShapeJson,
    modo: 'OMITIR_EXISTENTES',
    personasDestino,
    cuenta: adminCuenta,
    adminInfo: { uid: adminCuenta.uid, nombre: adminCuenta.nombre, rol: 'ADMIN' },
  });
  assert(resBackupImport.nuevoUltimoSecuencial === 5, 'El contador secuencial nunca retrocede (permanece en 5 al importar #3)');

  // 7. Rechazo de JSON corrupto o datos inválidos
  const analisisInvalido = analizarArchivoImportacionPatrullas('{ no valido');
  assert(!analisisInvalido.valido && analisisInvalido.errores.length > 0, 'Rechaza JSON malformado');

  const analisisFechaMala = analizarArchivoImportacionPatrullas(
    JSON.stringify([
      {
        numeroSecuencial: 1,
        fecha: '2026-02-31',
        personaNombre: 'GARCIA',
        personaEmpleo: 'ROL 2',
        estado: 'PROGRAMADA',
      },
    ])
  );
  assert(!analisisFechaMala.valido, 'Rechaza fechas imposibles (2026-02-31)');

  const payloadManual = generarPayloadExportacionPatrullas(getPatrullasCacheSnapshot(), 5);
  assert(payloadManual.totalPatrullas === 4 && payloadManual.ultimoNumeroSecuencial === 5, 'Snapshot final coherente tras todas las importaciones');

  console.log(`\nResultado: ${passedTests}/${totalTests} checks superados.`);
  if (failedTests > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Error ejecutando tests:', err);
  process.exit(1);
});
