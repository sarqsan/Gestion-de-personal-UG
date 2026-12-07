/**
 * TEST SUITE: TRANSPARENCIA U.G., PATRULLAS INDIVIDUALES Y ELIMINACIÓN DE TEXTO LIBRE
 */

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

import fs from 'fs';
import path from 'path';
import {
  evaluarCandidatosCambioIndividualUG,
  evaluarCandidatosPermutaUG,
  evaluarCandidatosCambioPatrulla,
  crearSolicitudCambio,
  responderSolicitudCompanero,
  resolverSolicitudAdmin,
  getDocumentoFirmado,
  clearMemorySolicitudesTest,
} from '../src/services/cambiosService';
import { setMemoryServiciosTest, setMemoryCuadrantesTest, clearMemoryServiciosTest } from '../src/services/cuadranteService';
import { setMemoryPatrullasTest, clearMemoryPatrullasTest, getPatrullas } from '../src/services/patrullaService';
import { setMemoryPersonasCache, clearPersonasCache } from '../src/services/personasService';
import { generarDocumentoCambioExcelData } from '../src/services/documentoCambioExcelService';
import { CuadranteMaestro, Persona, ServicioAsignacion, ServicioDia } from '../src/types';
import { Patrulla } from '../src/types/patrullaTypes';

let passCount = 0;
let failCount = 0;

function assert(cond: boolean, label: string) {
  if (cond) {
    passCount++;
    console.log(`  ✅ [PASS] ${label}`);
  } else {
    failCount++;
    console.error(`  ❌ [FAIL] ${label}`);
    process.exitCode = 1;
  }
}

const mkPersona = (
  id: string,
  nombre: string,
  empleo: 'ROL 1' | 'ROL 2',
  activo: boolean = true
): Persona => ({
  id,
  nombre,
  empleo,
  grupo: 'U.G.',
  tipoServicio: 'GUARDIA',
  telefono: '600000000',
  activo,
  fechaCreacion: '2026-01-01',
  fechaActualizacion: '2026-01-01',
});

const mkAsign = (id: string, empleo: 'ROL 1' | 'ROL 2'): ServicioAsignacion => ({
  personaIdOriginal: id,
  personaIdReal: id,
  empleoRequerido: empleo,
  estadoAsignacion: 'PROGRAMADO',
  tipoOrigen: 'GENERADO_AUTOMATICO',
});

const mkDia = (
  fecha: string,
  opts?: {
    rol2?: string[];
    rol1?: string[];
    imagRol2?: string;
    imagRol1?: string;
    ausencias?: string[];
  }
): ServicioDia => ({
  id: `srv-${fecha}`,
  cuadranteId: 'cuad-test-ug',
  fecha,
  diaSemana: new Date(fecha + 'T00:00:00').getDay(),
  esFinDeSemana: [0, 6].includes(new Date(fecha + 'T00:00:00').getDay()),
  titulares: {
    rol1: (opts?.rol1 || []).map((id) => mkAsign(id, 'ROL 1')) as any,
    rol2: (opts?.rol2 || []).map((id) => mkAsign(id, 'ROL 2')) as any,
  },
  imaginarias: {
    rol1: opts?.imagRol1 ? mkAsign(opts.imagRol1, 'ROL 1') : undefined,
    rol2: opts?.imagRol2 ? mkAsign(opts.imagRol2, 'ROL 2') : undefined,
  },
  ausencias: (opts?.ausencias || []).map((id) => ({
    personaId: id,
    motivo: 'PERMISOS',
    fecha,
  })) as any,
}) as any as ServicioDia;

async function run() {
  console.log('======================================================================');
  console.log('🧪 TEST SUITE: TRANSPARENCIA U.G. + PATRULLAS INDIVIDUALES');
  console.log('======================================================================');

  const sol = mkPersona('p-sol', 'Solicitante Uno', 'ROL 2');
  const peerCompat = mkPersona('p-compat', 'Companero Compatible', 'ROL 2');
  const peerSinRecip = mkPersona('p-sin-recip', 'Companero Sin Devolucion', 'ROL 2');
  const peerTitD = mkPersona('p-tit-d', 'Companero Titular D', 'ROL 2');
  const peerImagD = mkPersona('p-imag-d', 'Companero Imag D', 'ROL 2');
  const peerSalD1 = mkPersona('p-sal-d1', 'Companero Saliente D1', 'ROL 2');
  const peerImagD1 = mkPersona('p-imag-d1', 'Companero Imag D1', 'ROL 2');
  const peerImagDP1 = mkPersona('p-imag-dp1', 'Companero Imag DP1', 'ROL 2');
  const peerAusD = mkPersona('p-aus-d', 'Companero Ausencia D', 'ROL 2');
  const peerOtraPat = mkPersona('p-otra-pat', 'Companero Otra Patrulla', 'ROL 2');
  const peerRol1 = mkPersona('p-rol1', 'Companero Rol Uno', 'ROL 1');
  const peerInactivo = mkPersona('p-inactivo', 'Companero Inactivo', 'ROL 2', false);

  const personas: Persona[] = [
    sol,
    peerCompat,
    peerSinRecip,
    peerTitD,
    peerImagD,
    peerSalD1,
    peerImagD1,
    peerImagDP1,
    peerAusD,
    peerOtraPat,
    peerRol1,
    peerInactivo,
  ];

  const D_ANT = '2028-06-14';
  const D = '2028-06-15';
  const D_SIG = '2028-06-16';
  const D_FUT = '2028-06-25';

  const servicios: ServicioDia[] = [
    mkDia(D_ANT, { rol2: [peerSalD1.id], imagRol2: peerImagD1.id }),
    mkDia(D, {
      rol2: [sol.id, peerTitD.id],
      imagRol2: peerImagD.id,
      ausencias: [peerAusD.id],
    }),
    mkDia(D_SIG, { imagRol2: peerImagDP1.id }),
    mkDia(D_FUT, { rol2: [peerCompat.id] }),
  ];

  // -------------------------------------------------------------------------
  // 1. Transparencia U.G. Cambio Individual
  // -------------------------------------------------------------------------
  console.log('\n--- 1. Transparencia U.G. Cambio Individual ---');
  const resUGInd = evaluarCandidatosCambioIndividualUG({
    solicitante: sol,
    fechaServicio: D,
    servicios,
    personas,
  });

  assert(
    resUGInd.compatibles.some((c) => c.persona.id === peerCompat.id),
    'Companero Compatible aparece en compatibles U.G.'
  );
  assert(
    resUGInd.compatibles.some((c) => c.persona.id === peerSinRecip.id),
    'Companero Sin Devolucion aparece en compatibles en cambio individual U.G.'
  );
  assert(
    !resUGInd.todos.some((c) => c.persona.id === peerRol1.id || c.persona.id === peerInactivo.id),
    'Companeros de otro rol o inactivos no se incluyen en evaluacion mismo rol U.G.'
  );

  const incompTit = resUGInd.incompatibles.find((c) => c.persona.id === peerTitD.id);
  assert(
    Boolean(incompTit && incompTit.motivos.some((m) => m.codigoRegla === 'UG-TITULAR-D')),
    'Titular mismo dia D aparece en incompatibles con UG-TITULAR-D'
  );

  const incompSal = resUGInd.incompatibles.find((c) => c.persona.id === peerSalD1.id);
  assert(
    Boolean(incompSal && incompSal.motivos.some((m) => m.codigoRegla === 'UG-DESCANSO-D1-TIT')),
    'Saliente de guardia D-1 aparece en incompatibles con UG-DESCANSO-D1-TIT'
  );

  const incompAus = resUGInd.incompatibles.find((c) => c.persona.id === peerAusD.id);
  assert(
    Boolean(incompAus && incompAus.motivos.some((m) => m.codigoRegla === 'UG-AUSENCIA')),
    'Ausencia registrada en D aparece en incompatibles con UG-AUSENCIA'
  );

  // -------------------------------------------------------------------------
  // 2. Transparencia U.G. Permutas (Compatibles / Sin Reciprocidad / Incompatibles)
  // -------------------------------------------------------------------------
  console.log('\n--- 2. Transparencia U.G. Permuta ---');
  const resUGPerm = evaluarCandidatosPermutaUG({
    solicitante: sol,
    fechaServicioA: D,
    servicios,
    personas,
    slotTipoA: 'rol2_1',
    tipoCambioA: 'SERVICIO',
    hoyStr: '2028-06-01',
  });

  const permCompat = resUGPerm.compatibles.find((c) => c.persona.id === peerCompat.id);
  assert(
    Boolean(permCompat && permCompat.serviciosViables && permCompat.serviciosViables.some((s) => s.fecha === D_FUT)),
    'Permuta U.G. lista al companero con guardia futura viable en Compatibles'
  );
  assert(
    resUGPerm.sinReciprocidad.some((c) => c.persona.id === peerSinRecip.id),
    'Permuta U.G. lista en Sin Devolucion al companero libre en D sin turnos futuros'
  );
  assert(
    resUGPerm.incompatibles.some((c) => c.persona.id === peerTitD.id),
    'Permuta U.G. lista en Incompatibles con motivo detallado a quien tiene servicio en D'
  );

  // -------------------------------------------------------------------------
  // 3. Transparencia Patrullas Individuales (Excepcion Imaginaria D-1 incluida)
  // -------------------------------------------------------------------------
  console.log('\n--- 3. Transparencia Cambio Individual de Patrulla U.G. ---');
  const patrullaSol: Patrulla = {
    id: 'pat-sol-1',
    numeroSecuencial: 42,
    fecha: D,
    tipoJornada: 'DÍA',
    hora: '10:00',
    personaId: sol.id,
    personaNombre: sol.nombre,
    personaEmpleo: 'ROL 2',
    estado: 'PROGRAMADA',
    horasComputables: 0,
    cuadranteId: 'cuad-test-ug',
    origenAsignacion: 'MANUAL_ADMIN',
    creadoPorUid: 'admin',
    creadoPorNombre: 'Admin',
    fechaCreacion: '2028-06-01T09:00:00.000Z',
  };

  const patrullaOtra: Patrulla = {
    ...patrullaSol,
    id: 'pat-otra-1',
    numeroSecuencial: 43,
    hora: '18:00',
    tipoJornada: 'NOCHE',
    personaId: peerOtraPat.id,
    personaNombre: peerOtraPat.nombre,
  };

  // Para probar patrulla sobre dia sin guardia del solicitante, usamos un solicitante libre en D
  const solPat = mkPersona('p-sol-pat', 'Solicitante Patrulla', 'ROL 2');
  const patrullaTest: Patrulla = {
    ...patrullaSol,
    personaId: solPat.id,
    personaNombre: solPat.nombre,
  };

  const evalPat = evaluarCandidatosCambioPatrulla({
    solicitante: solPat,
    patrulla: patrullaTest,
    servicios,
    patrullas: [patrullaTest, patrullaOtra],
    personas: [...personas, solPat],
  });

  assert(
    evalPat.compatibles.some((c) => c.persona.id === peerCompat.id),
    'ROL 2 libre cumple compatibilidad para patrulla'
  );
  assert(
    evalPat.compatibles.some((c) => c.persona.id === peerImagD1.id),
    'Excepcion confirmada: ROL 2 con Imaginaria el dia anterior (D-1) ES compatible para patrulla'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerRol1.id)?.motivos.some((m) => m.codigoRegla === 'PAT-ROL')),
    'ROL 1 incompatible para patrulla con codigo PAT-ROL'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerOtraPat.id)?.motivos.some((m) => m.codigoRegla === 'PAT-MISMO-DIA')),
    'Companero con otra patrulla el mismo dia incompatible con PAT-MISMO-DIA'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerAusD.id)?.motivos.some((m) => m.codigoRegla === 'PAT-AUSENCIA')),
    'Companero con ausencia en D incompatible con PAT-AUSENCIA'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerTitD.id)?.motivos.some((m) => m.codigoRegla === 'PAT-TITULAR-D')),
    'Companero con guardia titular en D incompatible con PAT-TITULAR-D'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerImagD.id)?.motivos.some((m) => m.codigoRegla === 'PAT-IMAG-D')),
    'Companero con imaginaria en D incompatible con PAT-IMAG-D'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerSalD1.id)?.motivos.some((m) => m.codigoRegla === 'PAT-SALIENTE-D1')),
    'Companero saliente de guardia 24h de D-1 incompatible con PAT-SALIENTE-D1'
  );
  assert(
    Boolean(evalPat.incompatibles.find((c) => c.persona.id === peerImagDP1.id)?.motivos.some((m) => m.codigoRegla === 'PAT-IMAG-DP1')),
    'Companero con imaginaria en D+1 incompatible con PAT-IMAG-DP1'
  );

  // -------------------------------------------------------------------------
  // 4. Flujo completo de Cambio Individual de Patrulla (Solicita A -> Acepta B -> Aprueba Admin)
  // -------------------------------------------------------------------------
  console.log('\n--- 4. Flujo Completo de Cambio Individual de Patrulla ---');
  clearMemorySolicitudesTest();
  clearMemoryServiciosTest();
  clearMemoryPatrullasTest();

  const cuadMaster: CuadranteMaestro = {
    id: 'cuad-test-ug',
    cicloId: '2028-06',
    nombre: 'Junio 2028 UG',
    tipoServicio: 'GUARDIA',
    estado: 'CONFIRMADO',
    fechaInicio: '2028-06-01',
    fechaFin: '2028-06-30',
    totalDias: 30,
    totalPersonas: personas.length + 1,
    totalRol1: 1,
    totalRol2: personas.length,
    creadoPorUid: 'admin',
    metricasEquilibrio: {} as any,
    fechaCreacion: '2028-06-01T08:00:00.000Z',
  };

  clearPersonasCache();
  setMemoryPersonasCache([...personas, solPat]);
  setMemoryCuadrantesTest([cuadMaster]);
  setMemoryServiciosTest('cuad-test-ug', servicios);
  setMemoryPatrullasTest([patrullaTest, patrullaOtra]);

  const resCrear = await crearSolicitudCambio({
    cuadranteId: 'cuad-test-ug',
    servicioId: patrullaTest.id,
    fechaServicio: patrullaTest.fecha,
    puesto: solPat.empleo,
    slotTipo: 'patrulla_ug',
    tipoCambio: 'PATRULLA',
    patrullaId: patrullaTest.id,
    patrulla: patrullaTest,
    patrullas: [patrullaTest, patrullaOtra],
    modalidad: 'PERMUTA', // Aunque se intente pasar PERMUTA, debe forzarse CAMBIO_INDIVIDUAL
    servicioDevolucionFecha: D_FUT, // Debe descartarse para patrulla
    solicitante: solPat,
    destinatario: peerImagD1,
    servicios,
  });

  assert(resCrear.success && Boolean(resCrear.solicitud), 'Solicitud de cambio de patrulla creada');
  assert(
    resCrear.solicitud?.modalidad === 'CAMBIO_INDIVIDUAL' &&
      resCrear.solicitud?.tipoCambio === 'PATRULLA' &&
      resCrear.solicitud?.slotTipo === 'patrulla_ug' &&
      !resCrear.solicitud?.servicioDevolucionFecha,
    'Solicitud de patrulla fuerza CAMBIO_INDIVIDUAL sin servicio de devolucion'
  );

  const solId = resCrear.solicitud!.id;
  const resContra = await responderSolicitudCompanero({
    solicitudId: solId,
    accion: 'CONTRAOFERTA',
    contraofertaFecha: D_FUT,
    personaInfo: { id: peerImagD1.id, nombre: peerImagD1.nombre, empleo: peerImagD1.empleo },
    servicios,
    personas: [...personas, solPat],
  });
  assert(!resContra.success, 'Contraoferta estrictamente bloqueada en solicitudes de patrulla');

  const resAceptar = await responderSolicitudCompanero({
    solicitudId: solId,
    accion: 'ACEPTAR',
    firmaDestinatario: 'FIRMA_B',
    personaInfo: { id: peerImagD1.id, nombre: peerImagD1.nombre, empleo: peerImagD1.empleo },
  });
  assert(resAceptar.success, 'Companero B acepta cambio de patrulla -> pasa a PENDIENTE_ADMIN');

  const resAdmin = await resolverSolicitudAdmin({
    solicitudId: solId,
    aprobada: true,
    adminInfo: { uid: 'admin-1', nombre: 'Admin Principal' },
    personas: [...personas, solPat],
    servicios,
  });
  assert(resAdmin.success && Boolean(resAdmin.documentoId), 'Admin aprueba solicitud de patrulla y genera documento');

  const patsFinal = await getPatrullas();
  const patActualizada = patsFinal.find((p) => p.id === patrullaTest.id);
  assert(
    Boolean(patActualizada && patActualizada.personaId === peerImagD1.id && patActualizada.estado === 'SUSTITUIDA'),
    'Patrulla reasignada al companero B con estado SUSTITUIDA tras aprobacion admin'
  );

  const docFirmado = await getDocumentoFirmado(resAdmin.documentoId!);
  assert(
    Boolean(docFirmado && docFirmado.tipoCambio === 'PATRULLA' && docFirmado.motivo === ''),
    'Documento firmado emitido con tipoCambio PATRULLA y motivo vacio'
  );

  const excelRes = await generarDocumentoCambioExcelData(docFirmado!, {
    cuadranteProp: cuadMaster,
    serviciosProp: servicios,
    personasProp: [...personas, solPat],
  });
  assert(
    Boolean(excelRes.success && excelRes.buffer && excelRes.buffer.byteLength > 0),
    'Excel de diligencia generado correctamente para cambio de patrulla sin motivo'
  );

  // -------------------------------------------------------------------------
  // 5. Verificaciones de UI y ausencia de palabra prohibida
  // -------------------------------------------------------------------------
  console.log('\n--- 5. Verificaciones de Formularios y Palabra Prohibida ---');
  const modalSolicitarSrc = fs.readFileSync(
    path.resolve('src/components/cambios/SolicitarCambioModal.tsx'),
    'utf-8'
  );
  const modalResponderSrc = fs.readFileSync(
    path.resolve('src/components/cambios/ResponderContraofertaModal.tsx'),
    'utf-8'
  );

  assert(
    !modalSolicitarSrc.includes('<textarea') && !modalSolicitarSrc.includes('4. Motivo'),
    'SolicitarCambioModal no contiene textarea ni el antiguo punto 4 de motivo libre'
  );
  assert(
    !modalResponderSrc.includes('<textarea'),
    'ResponderContraofertaModal no contiene textarea de texto libre'
  );

  const filesToAudit = [
    'src/types/index.ts',
    'src/services/cambiosService.ts',
    'src/services/documentoCambioExcelService.ts',
    'src/components/cambios/SelectorTransparenteCandidatosUS.tsx',
    'src/components/cambios/SolicitarCambioModal.tsx',
    'src/components/cambios/ResponderContraofertaModal.tsx',
    'src/components/cambios/VerDocumentoCambioModal.tsx',
    'src/components/cambios/DocumentosCambioSection.tsx',
    'src/components/cambios/DetalleAprobacionCambioModal.tsx',
    'src/pages/UserPortalPage.tsx',
    'src/pages/AdminDashboardPage.tsx',
  ];

  const badMatches: string[] = [];
  const forbiddenWordRegex = new RegExp('seguri' + 'dad', 'i');
  for (const rel of filesToAudit) {
    const content = fs.readFileSync(path.resolve(rel), 'utf-8');
    const cleaned = content.replace(/US_SEGURIDAD/g, 'US_UNIT_LITERAL');
    if (forbiddenWordRegex.test(cleaned)) {
      badMatches.push(rel);
    }
  }
  assert(badMatches.length === 0, `Cero apariciones de la palabra prohibida en archivos editados (${badMatches.join(', ')})`);

  console.log('======================================================================');
  console.log(`RESULTADO FINAL: ${passCount} PASS | ${failCount} FAIL`);
  console.log('======================================================================');
  if (failCount > 0) process.exit(1);
}

run().catch((e) => {
  console.error('Error fatal en test:', e);
  process.exit(1);
});
