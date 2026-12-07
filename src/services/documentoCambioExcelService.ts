import ExcelJS from 'exceljs';
import { DocumentoCambioFirmado, CuadranteMaestro, ServicioDia, Persona } from '../types';
import { getCuadranteById, getServiciosByCuadranteId, getCuadrantes } from './cuadranteService';
import { getPersonas } from './personasService';
import { getPatrullas } from './patrullaService';
import { getDiaEspecialConfig } from './diasEspecialesService';
import { getRolUG, getApellidoUGMasked, maskNombreUsuario, MaskNombreOptions, NOMBRE_GRUPO_UG } from '../utils/ugNomenclatura';
import { getEstadoPersonaEnServicio, MESES_CICLO } from './excelCuadranteExport';
import { Patrulla } from '../types/patrullaTypes';
import { getEstadoEnDiaUS, calcularMetricasPersonaUS } from './excelUSCuadranteExport';
import { clasificarDiaUS } from './cuadranteUSCalendarHelper';
import { getFestivoInfoUS } from './festivosUSService';

const BORDER_THIN_GRAY: Partial<ExcelJS.Borders> = {
  top: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  left: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  bottom: { style: 'thin', color: { argb: 'FFCBD5E1' } },
  right: { style: 'thin', color: { argb: 'FFCBD5E1' } },
};

const BORDER_HEADER: Partial<ExcelJS.Borders> = {
  top: { style: 'medium', color: { argb: 'FF0F172A' } },
  left: { style: 'thin', color: { argb: 'FF475569' } },
  bottom: { style: 'medium', color: { argb: 'FF0F172A' } },
  right: { style: 'thin', color: { argb: 'FF475569' } },
};

const BORDER_CAMBIO_DESTACADO: Partial<ExcelJS.Borders> = {
  top: { style: 'medium', color: { argb: 'FFB45309' } }, // Borde ámbar/dorado destacado
  left: { style: 'medium', color: { argb: 'FFB45309' } },
  bottom: { style: 'medium', color: { argb: 'FFB45309' } },
  right: { style: 'medium', color: { argb: 'FFB45309' } },
};

const DIAS_SEMANA_CORTO = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];

const NOMBRES_MESES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre',
];

/**
 * Helper para formatear una fecha ISO a texto en castellano
 */
const formatearFechaEspanol = (fechaStr?: string): string => {
  if (!fechaStr) return 'No especificada';
  try {
    const d = new Date(fechaStr);
    if (isNaN(d.getTime())) return fechaStr;
    return d.toLocaleDateString('es-ES', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
    });
  } catch {
    return fechaStr;
  }
};

const formatearFechaHoraEspanol = (fechaIso?: string): string => {
  if (!fechaIso) return 'No registrada';
  try {
    const d = new Date(fechaIso);
    if (isNaN(d.getTime())) return fechaIso;
    return d.toLocaleString('es-ES', {
      day: '2-digit',
      month: '2-digit',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return fechaIso;
  }
};

/**
 * Obtiene la información del mes (nombre, días, año) a partir de una fecha YYYY-MM-DD
 */
const getMesInfoFromFecha = (fechaStr: string) => {
  const parts = fechaStr.split('-');
  const anio = parseInt(parts[0], 10) || 2026;
  const mes = parseInt(parts[1], 10) || 9;
  const key = `${anio}-${mes.toString().padStart(2, '0')}`;
  const nombreMes = NOMBRES_MESES[mes - 1] || 'Mes';
  const diasEnMes = new Date(anio, mes, 0).getDate();

  // Buscar si coincide con los meses del ciclo
  const mesCiclo = MESES_CICLO.find((m) => m.key === key);
  if (mesCiclo) return mesCiclo;

  return {
    key,
    nombre: `${nombreMes} ${anio}`,
    dias: diasEnMes,
    anio,
    mes,
  };
};

/**
 * Genera y descarga el archivo Excel (.xlsx) asociado al cambio autorizado.
 * El documento contiene:
 *  - HOJA 1: "DILIGENCIA CAMBIO" con todos los datos legales, firmas, explicación clara y trazabilidad.
 *  - HOJA 2: "CUADRANTE MES AFECTADO" con el cuadrante mensual completo vigente tras la autorización,
 *            con el formato del Excel de cuadrantes y los días/personas afectados destacados.
 */
export const arrayBufferToBase64 = (buffer: ArrayBuffer): string => {
  let binary = '';
  const bytes = new Uint8Array(buffer);
  const len = bytes.byteLength;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk as unknown as number[]);
  }
  return btoa(binary);
};

/**
 * Construye la Hoja 2 del Cuadrante Mensual de la U.S. tras una modificación o cambio,
 * destacando con borde y color ámbar las celdas afectadas por la resolución.
 */
function generarHojaCuadranteUSParaDocumento(
  wsCuadrante: ExcelJS.Worksheet,
  cuadrante: CuadranteMaestro,
  servicios: any[],
  personas: Persona[],
  documento: DocumentoCambioFirmado,
  mesInfo: any,
  maskOptions?: MaskNombreOptions
) {
  let personalUS = personas.filter(
    (p) => p.tipoServicio === 'US' || p.grupo === 'US_SEGURIDAD' || p.id === documento.personaA?.id || p.id === documento.personaB?.id
  );
  if (personalUS.length === 0) {
    personalUS = personas;
  }
  const personalOrdenado = [...personalUS].sort(
    (a, b) => (a.ordenRotacion ?? 999) - (b.ordenRotacion ?? 999) || a.nombre.localeCompare(b.nombre)
  );

  const serviciosMes = servicios
    .filter((s) => s.fecha && s.fecha.startsWith(mesInfo.key))
    .sort((a, b) => a.fecha.localeCompare(b.fecha));

  const numDias = mesInfo.dias;
  const totalCols = 3 + numDias + 12;

  wsCuadrante.getColumn(1).width = 5;
  wsCuadrante.getColumn(2).width = 28;
  wsCuadrante.getColumn(3).width = 12;

  for (let d = 0; d < numDias; d++) {
    wsCuadrante.getColumn(4 + d).width = 4.5;
  }

  const colTotalesStart = 4 + numDias;
  for (let t = 0; t < 12; t++) {
    wsCuadrante.getColumn(colTotalesStart + t).width = t >= 8 ? 12 : 8.5;
  }

  // FILA 1: TÍTULO PRINCIPAL
  wsCuadrante.mergeCells(1, 1, 1, totalCols);
  const rowTitle = wsCuadrante.getRow(1);
  rowTitle.height = 28;
  const cellTitle = wsCuadrante.getCell(1, 1);
  cellTitle.value = `UNIDAD U.S. (12H) — CUADRANTE DE SERVICIOS — ${mesInfo.nombre.toUpperCase()} (MODIFICACIÓN: ${documento.codigoVerificacion})`;
  cellTitle.font = { name: 'Calibri', size: 12, bold: true, color: { argb: 'FFFFFFFF' } };
  cellTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };
  cellTitle.alignment = { vertical: 'middle', horizontal: 'center' };

  // FILA 2: SUBTÍTULO
  wsCuadrante.mergeCells(2, 1, 2, totalCols);
  const rowSub = wsCuadrante.getRow(2);
  rowSub.height = 20;
  const cellSub = wsCuadrante.getCell(2, 1);
  cellSub.value = `Ciclo: ${cuadrante.nombre} | Versión vigente tras modificación en fecha ${formatearFechaEspanol(documento.fechaServicioA)} | Celdas modificadas resaltadas con recuadro ámbar`;
  cellSub.font = { name: 'Calibri', size: 9, italic: true, color: { argb: 'FFE2E8F0' } };
  cellSub.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
  cellSub.alignment = { vertical: 'middle', horizontal: 'center' };

  // FILA 3: Separador
  wsCuadrante.getRow(3).height = 6;

  // FILA 4 & 5: CABECERAS
  wsCuadrante.getRow(4).height = 18;
  wsCuadrante.getRow(5).height = 18;

  const headersFijos = [
    { col: 1, label: 'Nº' },
    { col: 2, label: 'PERSONAL / APELLIDOS Y NOMBRE' },
    { col: 3, label: 'ROL' },
  ];

  headersFijos.forEach((h) => {
    wsCuadrante.mergeCells(4, h.col, 5, h.col);
    const c = wsCuadrante.getCell(4, h.col);
    c.value = h.label;
    c.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    c.alignment = { vertical: 'middle', horizontal: h.col === 2 ? 'left' : 'center', indent: h.col === 2 ? 1 : 0 };
    c.border = BORDER_HEADER;
    wsCuadrante.getCell(5, h.col).border = BORDER_HEADER;
  });

  const nombresDiasSemana = ['D', 'L', 'M', 'X', 'J', 'V', 'S'];

  for (let d = 1; d <= numDias; d++) {
    const colIdx = 3 + d;
    const fechaStr = `${mesInfo.key}-${d.toString().padStart(2, '0')}`;
    const dateObj = new Date(fechaStr);
    const diaSemana = dateObj.getDay();
    const letraDia = nombresDiasSemana[diaSemana];

    const info = clasificarDiaUS(fechaStr);
    const esFestivo = info.esFestivo;
    const esFinSemana = info.esFinDeSemana;

    let headerBg = 'FF334155';
    let headerFg = 'FFFFFFFF';
    if (esFestivo) {
      headerBg = 'FFFEF3C7';
      headerFg = 'FFB45309';
    } else if (esFinSemana) {
      headerBg = 'FFFFE4E6';
      headerFg = 'FF9F1239';
    }

    const c4 = wsCuadrante.getCell(4, colIdx);
    c4.value = letraDia;
    c4.font = { name: 'Calibri', size: 9, bold: true, color: { argb: headerFg } };
    c4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerBg } };
    c4.alignment = { vertical: 'middle', horizontal: 'center' };
    c4.border = BORDER_HEADER;

    const c5 = wsCuadrante.getCell(5, colIdx);
    c5.value = d;
    c5.font = { name: 'Calibri', size: 10, bold: true, color: { argb: headerFg } };
    c5.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: headerBg } };
    c5.alignment = { vertical: 'middle', horizontal: 'center' };
    c5.border = BORDER_HEADER;

    if (esFestivo) {
      const festInfo = getFestivoInfoUS(fechaStr);
      if (festInfo.nombre) c5.note = `Festivo: ${festInfo.nombre}`;
    }
  }

  const cabecerasTotales = [
    { label: 'D (12h)', bg: 'FF2563EB', fg: 'FFFFFFFF' },
    { label: 'N (12h)', bg: 'FF1E1B4B', fg: 'FFFFFFFF' },
    { label: 'F.S.', bg: 'FF9F1239', fg: 'FFFFFFFF' },
    { label: 'I (24h)', bg: 'FFD97706', fg: 'FFFFFFFF' },
    { label: 'PR (7h)', bg: 'FF059669', fg: 'FFFFFFFF' },
    { label: 'V (7h)', bg: 'FF06B6D4', fg: 'FFFFFFFF' },
    { label: 'PER (7h)', bg: 'FFF43F5E', fg: 'FFFFFFFF' },
    { label: 'AP (7h)', bg: 'FF0D9488', fg: 'FFFFFFFF' },
    { label: 'TOTAL SERV.', bg: 'FF0F172A', fg: 'FFFFFFFF' },
    { label: 'HORAS COMP.', bg: 'FF047857', fg: 'FFFFFFFF' },
    { label: 'HORAS MÁX.', bg: 'FF475569', fg: 'FFFFFFFF' },
    { label: 'DIFERENCIA', bg: 'FF334155', fg: 'FFFFFFFF' },
  ];

  cabecerasTotales.forEach((ct, idx) => {
    const colIdx = colTotalesStart + idx;
    wsCuadrante.mergeCells(4, colIdx, 5, colIdx);
    const c = wsCuadrante.getCell(4, colIdx);
    c.value = ct.label;
    c.font = { name: 'Calibri', size: 9, bold: true, color: { argb: ct.fg } };
    c.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: ct.bg } };
    c.alignment = { vertical: 'middle', horizontal: 'center', wrapText: true };
    c.border = BORDER_HEADER;
    wsCuadrante.getCell(5, colIdx).border = BORDER_HEADER;
  });

  let filaActual = 6;
  personalOrdenado.forEach((p, pIdx) => {
    const row = wsCuadrante.getRow(filaActual);
    row.height = 20;

    const cNum = wsCuadrante.getCell(filaActual, 1);
    cNum.value = p.ordenRotacion ?? pIdx + 1;
    cNum.font = { name: 'Calibri', size: 9, color: { argb: 'FF64748B' } };
    cNum.alignment = { vertical: 'middle', horizontal: 'center' };
    cNum.border = BORDER_THIN_GRAY;

    const cNom = wsCuadrante.getCell(filaActual, 2);
    cNom.value = maskNombreUsuario(p.nombre, { ...maskOptions, targetPersonaId: p.id });
    cNom.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF0F172A' } };
    cNom.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    cNom.border = BORDER_THIN_GRAY;

    const cEmp = wsCuadrante.getCell(filaActual, 3);
    cEmp.value = p.empleo;
    cEmp.font = { name: 'Calibri', size: 9, color: { argb: 'FF334155' } };
    cEmp.alignment = { vertical: 'middle', horizontal: 'center' };
    cEmp.border = BORDER_THIN_GRAY;

    for (let d = 1; d <= numDias; d++) {
      const colIdx = 3 + d;
      const fechaStr = `${mesInfo.key}-${d.toString().padStart(2, '0')}`;
      const srv = serviciosMes.find((s) => s.fecha === fechaStr) || { fecha: fechaStr, diaSemana: new Date(fechaStr).getDay() };
      const est = getEstadoEnDiaUS(srv as any, p.id, p.nombre);

      const cell = wsCuadrante.getCell(filaActual, colIdx);
      cell.value = est.codigo;
      cell.alignment = { vertical: 'middle', horizontal: 'center' };

      const esDiaAfectado = fechaStr === documento.fechaServicioA || fechaStr === documento.fechaServicioB;
      const esPersonaAfectada = p.id === documento.personaA?.id || p.id === documento.personaB?.id;
      const esCeldaModificada = esDiaAfectado && (esPersonaAfectada || documento.personaA?.id === 'US_ADMIN');

      if (esCeldaModificada) {
        cell.border = BORDER_CAMBIO_DESTACADO;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
        cell.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF92400E' } };
        cell.note = `Modificación Aplicada (${documento.codigoVerificacion}): ${documento.detalles || 'Cambio aplicado'}`;
      } else {
        cell.border = BORDER_THIN_GRAY;
        cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: est.bgColor } };
        cell.font = { name: 'Calibri', size: 9, bold: est.isBold, color: { argb: est.textColor } };
      }
    }

    const met = calcularMetricasPersonaUS(p, serviciosMes as any);
    const valoresTotales = [
      met.totalDiurnos,
      met.totalNocturnos,
      met.totalFinDeSemana,
      met.totalImaginarias,
      met.totalPresentes,
      met.diasVacaciones,
      met.diasPermiso,
      met.diasAsuntosPropios,
      met.totalServicios,
      met.totalHorasComputables,
      met.horasMaximasAsignables,
      met.diferenciaHoras,
    ];

    valoresTotales.forEach((val, tIdx) => {
      const colIdx = colTotalesStart + tIdx;
      const cTot = wsCuadrante.getCell(filaActual, colIdx);
      cTot.border = BORDER_THIN_GRAY;
      cTot.alignment = { vertical: 'middle', horizontal: 'center' };

      if (tIdx === 9) {
        cTot.value = `${val}h`;
        cTot.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF065F46' } };
        cTot.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } };
      } else if (tIdx === 10) {
        cTot.value = `${val}h`;
        cTot.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF475569' } };
        cTot.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
      } else if (tIdx === 11) {
        const dif = Number(val);
        const signo = dif > 0 ? '+' : '';
        cTot.value = `${signo}${dif}h`;
        cTot.font = { name: 'Calibri', size: 9, bold: true, color: { argb: dif >= 0 ? 'FF15803D' : 'FFB91C1C' } };
        cTot.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: dif >= 0 ? 'FFDCFCE7' : 'FFFEE2E2' } };
      } else {
        cTot.value = val;
        cTot.font = { name: 'Calibri', size: 9, bold: tIdx === 8, color: { argb: 'FF0F172A' } };
        cTot.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      }
    });

    filaActual++;
  });
}

/**
 * Genera los datos binarios y base64 del Excel del cambio (Hoja Diligencia + Hoja Cuadrante del Mes).
 * NO recalcula ni altera nada: toma exactamente el estado vigente tras la autorización.
 */
export const generarDocumentoCambioExcelData = async (
  documento: DocumentoCambioFirmado,
  opciones?: {
    cuadranteProp?: CuadranteMaestro;
    serviciosProp?: ServicioDia[];
    personasProp?: Persona[];
    maskOptions?: MaskNombreOptions;
  }
): Promise<{
  success: boolean;
  message: string;
  filename?: string;
  buffer?: ArrayBuffer;
  base64?: string;
  mesNombre?: string;
  documento?: DocumentoCambioFirmado;
}> => {
  try {
    const mesInfo = getMesInfoFromFecha(documento.fechaServicioA);

    let personas = opciones?.personasProp;
    if (!personas || personas.length === 0) {
      personas = await getPersonas();
    }

    // 1. Cargar datos vigentes del cuadrante, servicios y personal
    let cuadrante = opciones?.cuadranteProp;
    if (!cuadrante && documento.cuadranteId) {
      cuadrante = (await getCuadranteById(documento.cuadranteId)) || undefined;
    }
    if (!cuadrante) {
      const todos = await getCuadrantes();
      cuadrante = todos.find((c) => c.estado === 'CONFIRMADO') || todos[0];
    }
    if (!cuadrante) {
      if (documento.tipoCambio === 'PATRULLA') {
        cuadrante = {
          id: documento.cuadranteId || 'ug-patrullas',
          cicloId: documento.fechaServicioA.substring(0, 7),
          nombre: `Patrullas U.G. (${mesInfo.nombre})`,
          tipoServicio: 'GUARDIA',
          estado: 'CONFIRMADO',
          fechaInicio: documento.fechaServicioA,
          fechaFin: documento.fechaServicioA,
          totalDias: mesInfo.dias,
          totalPersonas: personas.length,
          totalRol1: 0,
          totalRol2: personas.filter((p) => p.empleo === 'ROL 2').length,
          creadoPorUid: documento.autorizacionAdmin?.adminUid || 'admin',
          metricasEquilibrio: {} as any,
          fechaCreacion: documento.fechaEmision,
        };
      } else {
        throw new Error('No se encontró el cuadrante asociado a este documento.');
      }
    }

    let servicios = opciones?.serviciosProp;
    if (!servicios || servicios.length === 0) {
      servicios = cuadrante.id === 'ug-patrullas' ? [] : await getServiciosByCuadranteId(cuadrante.id);
    }

    const isUS =
      (cuadrante as any).tipoServicio === 'US' ||
      (documento as any).tipoServicio === 'US' ||
      (cuadrante as any).configuracionUS !== undefined ||
      (servicios[0] as any)?.diurno !== undefined ||
      Boolean((cuadrante as any).id?.includes('-us-'));

    let patrullas: Patrulla[] = [];
    try {
      patrullas = await getPatrullas();
    } catch {
      patrullas = [];
    }

    const maskOptions = opciones?.maskOptions;
    const nombrePersonaA = maskNombreUsuario(documento.personaA.nombre, {
      ...maskOptions,
      targetPersonaId: documento.personaA.id,
    });
    const nombrePersonaB = maskNombreUsuario(documento.personaB.nombre, {
      ...maskOptions,
      targetPersonaId: documento.personaB.id,
    });

    // 2. Crear el libro de Excel (ExcelJS)
    const workbook = new ExcelJS.Workbook();
    workbook.creator = `${NOMBRE_GRUPO_UG} - Gestor de Personal`;
    workbook.created = new Date();

    // =========================================================================
    // HOJA 1: "DILIGENCIA CAMBIO"
    // =========================================================================
    const wsCambio = workbook.addWorksheet('Diligencia Cambio', {
      pageSetup: {
        paperSize: 9, // A4
        orientation: 'portrait',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        margins: {
          left: 0.35,
          right: 0.35,
          top: 0.4,
          bottom: 0.4,
          header: 0.2,
          footer: 0.2,
        },
      },
    });

    wsCambio.views = [{ showGridLines: true }];

    // Ancho de columnas de la Hoja 1
    wsCambio.getColumn(1).width = 5;  // Espaciador izquierdo
    wsCambio.getColumn(2).width = 24; // Campo / Concepto
    wsCambio.getColumn(3).width = 28; // Solicitante / Antes
    wsCambio.getColumn(4).width = 28; // Destinatario / Después
    wsCambio.getColumn(5).width = 20; // Detalle adicional / Firma

    // Fila 1: TÍTULO SUPERIOR
    wsCambio.mergeCells('B2:E2');
    const cellT1 = wsCambio.getCell('B2');
    cellT1.value = isUS
      ? 'UNIDAD U.S. (12H) — SERVICIOS Y VIGILANCIA'
      : `${NOMBRE_GRUPO_UG} — GRUPO DE GUARDIA Y VIGILANCIA`;
    cellT1.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cellT1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } }; // Slate 900
    cellT1.alignment = { vertical: 'middle', horizontal: 'center' };
    wsCambio.getRow(2).height = 24;

    // Fila 2: SUBTÍTULO DILIGENCIA
    wsCambio.mergeCells('B3:E3');
    const cellT2 = wsCambio.getCell('B3');
    cellT2.value = isUS
      ? 'DILIGENCIA DE MODIFICACIÓN / CAMBIO EN CUADRANTE U.S.'
      : 'DILIGENCIA DE AUTORIZACIÓN DE CAMBIO EN CUADRANTE';
    cellT2.font = { name: 'Calibri', size: 13, bold: true, color: { argb: 'FFFFFFFF' } };
    cellT2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } }; // Slate 800
    cellT2.alignment = { vertical: 'middle', horizontal: 'center' };
    wsCambio.getRow(3).height = 28;

    // Fila 3: ESTADO Y CÓDIGO CSV
    wsCambio.mergeCells('B4:E4');
    const cellT3 = wsCambio.getCell('B4');
    cellT3.value = `ESTADO: [ AUTORIZADO Y APLICADO EN CUADRANTE ]   |   CÓDIGO CSV: ${documento.codigoVerificacion}`;
    cellT3.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FF065F46' } }; // Emerald 800
    cellT3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFD1FAE5' } }; // Emerald 100
    cellT3.alignment = { vertical: 'middle', horizontal: 'center' };
    cellT3.border = BORDER_HEADER;
    wsCambio.getRow(4).height = 22;

    // Fila vacía
    wsCambio.getRow(5).height = 10;

    // SECCIÓN 1: DATOS GENERALES DEL EXPEDIENTE
    wsCambio.mergeCells('B6:E6');
    const sec1 = wsCambio.getCell('B6');
    sec1.value = '1. IDENTIFICACIÓN DEL CAMBIO Y EXPEDIENTE';
    sec1.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    sec1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    sec1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    wsCambio.getRow(6).height = 20;

    const tipoModificacionTexto =
      documento.tipoCambio === 'PATRULLA'
        ? 'Cambio Individual de Patrulla U.G.'
        : documento.tipoCambio === 'IMAGINARIA'
        ? 'Cambio de Imaginaria'
        : 'Permuta de Guardia 24 Horas';

    const datosGenerales = [
      { campo: 'Número / Ref. Expediente', val1: documento.id, val2: `CSV: ${documento.codigoVerificacion}` },
      { campo: 'Tipo de Modificación', val1: tipoModificacionTexto, val2: `Ciclo: ${cuadrante.nombre}` },
      { campo: 'Fecha y Hora Solicitud', val1: formatearFechaHoraEspanol(documento.personaA.fechaFirma), val2: `Emitido por: ${nombrePersonaA}` },
      { campo: 'Fecha y Hora Autorización', val1: formatearFechaHoraEspanol(documento.autorizacionAdmin.fechaAutorizacion), val2: `Autorizado por: ${documento.autorizacionAdmin.adminNombre}` },
      { campo: 'Estado Administrativo', val1: 'AUTORIZADO', val2: 'Ratificado en Cuadrante Mensual' },
    ];

    let currRow = 7;
    datosGenerales.forEach((d) => {
      const r = wsCambio.getRow(currRow);
      r.height = 19;

      const c1 = wsCambio.getCell(`B${currRow}`);
      c1.value = d.campo;
      c1.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF475569' } };
      c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      c1.border = BORDER_THIN_GRAY;
      c1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      wsCambio.mergeCells(`C${currRow}:D${currRow}`);
      const c2 = wsCambio.getCell(`C${currRow}`);
      c2.value = d.val1;
      c2.font = { name: 'Calibri', size: 9, bold: d.campo.includes('Estado'), color: { argb: d.campo.includes('Estado') ? 'FF065F46' : 'FF0F172A' } };
      c2.border = BORDER_THIN_GRAY;
      c2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c3 = wsCambio.getCell(`E${currRow}`);
      c3.value = d.val2;
      c3.font = { name: 'Calibri', size: 8, italic: true, color: { argb: 'FF64748B' } };
      c3.border = BORDER_THIN_GRAY;
      c3.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      currRow++;
    });

    // Fila vacía
    wsCambio.getRow(currRow).height = 10;
    currRow++;

    // SECCIÓN 2: INTERVINIENTES Y ASIGNACIONES
    wsCambio.mergeCells(`B${currRow}:E${currRow}`);
    const sec2 = wsCambio.getCell(`B${currRow}`);
    sec2.value = '2. INTERVINIENTES, SERVICIO CEDIDO Y COMPENSACIÓN ACORDADA';
    sec2.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    sec2.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    sec2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    wsCambio.getRow(currRow).height = 20;
    currRow++;

    // Cabecera de intervinientes
    const rHeadInt = wsCambio.getRow(currRow);
    rHeadInt.height = 19;
    const cConceptoH = wsCambio.getCell(`B${currRow}`);
    cConceptoH.value = 'Concepto';
    cConceptoH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cConceptoH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF475569' } };
    cConceptoH.border = BORDER_HEADER;
    cConceptoH.alignment = { vertical: 'middle', horizontal: 'center' };

    const cSolH = wsCambio.getCell(`C${currRow}`);
    cSolH.value = 'USUARIO QUE CEDE EL SERVICIO';
    cSolH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cSolH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E40AF' } }; // Azul
    cSolH.border = BORDER_HEADER;
    cSolH.alignment = { vertical: 'middle', horizontal: 'center' };

    const cDestH = wsCambio.getCell(`D${currRow}`);
    cDestH.value = 'USUARIO QUE ASUME EL SERVICIO';
    cDestH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cDestH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF065F46' } }; // Esmeralda
    cDestH.border = BORDER_HEADER;
    cDestH.alignment = { vertical: 'middle', horizontal: 'center' };

    const cObsH = wsCambio.getCell(`E${currRow}`);
    cObsH.value = 'Observaciones';
    cObsH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cObsH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF475569' } };
    cObsH.border = BORDER_HEADER;
    cObsH.alignment = { vertical: 'middle', horizontal: 'center' };
    currRow++;

    const esPatrullaDoc = documento.tipoCambio === 'PATRULLA';
    const patrullaEtiqueta = documento.patrullaNumero
      ? `Patrulla #${String(documento.patrullaNumero).padStart(3, '0')}${documento.patrullaHora ? ` (${documento.patrullaHora})` : ''}`
      : 'Patrulla U.G.';

    const filasInterv = [
      {
        concepto: 'Apellidos y Nombre',
        sol: nombrePersonaA,
        dest: nombrePersonaB,
        obs: 'Personal Activo U.G.',
      },
      {
        concepto: 'Rol Operativo',
        sol: `${documento.personaA.empleo} (${getRolUG(documento.personaA.empleo)})`,
        dest: `${documento.personaB.empleo} (${getRolUG(documento.personaB.empleo)})`,
        obs: 'Mismo rol operativo',
      },
      {
        concepto: 'Servicio Principal Afectado',
        sol: esPatrullaDoc
          ? `${formatearFechaEspanol(documento.fechaServicioA)} — ${patrullaEtiqueta}`
          : `${formatearFechaEspanol(documento.fechaServicioA)} (09:00 a 09:00)`,
        dest: esPatrullaDoc
          ? `Realiza ${patrullaEtiqueta} el ${formatearFechaEspanol(documento.fechaServicioA)}`
          : `Realiza la guardia del ${formatearFechaEspanol(documento.fechaServicioA)}`,
        obs: esPatrullaDoc
          ? 'Patrulla U.G. (0h computables)'
          : documento.tipoCambio === 'IMAGINARIA'
          ? 'Imaginaria de 24 horas'
          : 'Guardia presencial 24h',
      },
      {
        concepto: 'Compensación / Devolución',
        sol: esPatrullaDoc
          ? 'Cambio individual sin devolución'
          : documento.fechaServicioB
          ? `Asume servicio el ${formatearFechaEspanol(documento.fechaServicioB)}`
          : 'Sin devolución fijada en solicitud',
        dest: esPatrullaDoc
          ? 'Asume la patrulla individualmente'
          : documento.fechaServicioB
          ? `Cede servicio el ${formatearFechaEspanol(documento.fechaServicioB)}`
          : 'Conformidad sin contrapartida fijada',
        obs: esPatrullaDoc
          ? 'Cambio individual de patrulla'
          : documento.fechaServicioB
          ? 'Compensación cruzada'
          : 'Cesión simple autorizada',
      },
      ...(documento.motivo && documento.motivo.trim() !== ''
        ? [
            {
              concepto: 'Motivo Declarado',
              sol: documento.motivo.trim(),
              dest: 'Conforme con el acuerdo',
              obs: 'Declaración de los interesados',
            },
          ]
        : []),
    ];

    filasInterv.forEach((f) => {
      const r = wsCambio.getRow(currRow);
      r.height = 20;

      const c1 = wsCambio.getCell(`B${currRow}`);
      c1.value = f.concepto;
      c1.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF334155' } };
      c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      c1.border = BORDER_THIN_GRAY;
      c1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c2 = wsCambio.getCell(`C${currRow}`);
      c2.value = f.sol;
      c2.font = { name: 'Calibri', size: 9, color: { argb: 'FF0F172A' } };
      c2.border = BORDER_THIN_GRAY;
      c2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c3 = wsCambio.getCell(`D${currRow}`);
      c3.value = f.dest;
      c3.font = { name: 'Calibri', size: 9, color: { argb: 'FF0F172A' } };
      c3.border = BORDER_THIN_GRAY;
      c3.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c4 = wsCambio.getCell(`E${currRow}`);
      c4.value = f.obs;
      c4.font = { name: 'Calibri', size: 8, italic: true, color: { argb: 'FF64748B' } };
      c4.border = BORDER_THIN_GRAY;
      c4.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      currRow++;
    });

    // Fila vacía
    wsCambio.getRow(currRow).height = 10;
    currRow++;

    // SECCIÓN 3: EXPLICACIÓN CLARA PARA PERSONAL
    wsCambio.mergeCells(`B${currRow}:E${currRow}`);
    const sec3 = wsCambio.getCell(`B${currRow}`);
    sec3.value = '3. RESUMEN CLARO DE LA MODIFICACIÓN PARA PERSONAL';
    sec3.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    sec3.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    sec3.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    wsCambio.getRow(currRow).height = 20;
    currRow++;

    // Cuadro explicativo
    wsCambio.mergeCells(`B${currRow}:E${currRow + 3}`);
    const cellExplicacion = wsCambio.getCell(`B${currRow}`);
    const explicacionTexto = esPatrullaDoc
      ? `• SITUACIÓN ANTERIOR:
  ${nombrePersonaA} tenía asignada la ${patrullaEtiqueta} el día ${formatearFechaEspanol(documento.fechaServicioA)}.

• MODIFICACIÓN AUTORIZADA:
  La patrulla ha sido reasignada mediante cambio individual a ${nombrePersonaB} (0h computables, sin alterar servicios de guardia).

• IMPACTO EN CUADRANTE:
  El cuadrante mensual reflejado en la Hoja 2 de este archivo contiene la distribución completa resultante en vigor tras la aplicación de esta modificación.`
      : `• SITUACIÓN ANTERIOR:
  ${nombrePersonaA} tenía asignado el servicio el día ${formatearFechaEspanol(documento.fechaServicioA)}.

• MODIFICACIÓN AUTORIZADA:
  El servicio ha sido modificado y pasa a quedar asignado a ${nombrePersonaB}.${documento.fechaServicioB ? `\n  Asimismo, la guardia del día ${formatearFechaEspanol(documento.fechaServicioB)} pasa a quedar asignada a ${nombrePersonaA}.` : ''}

• IMPACTO EN CUADRANTE:
  El cuadrante mensual reflejado en la Hoja 2 de este archivo contiene la distribución completa resultante en vigor tras la aplicación de esta modificación.`;

    cellExplicacion.value = explicacionTexto;
    cellExplicacion.font = { name: 'Calibri', size: 9, color: { argb: 'FF0F172A' } };
    cellExplicacion.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    cellExplicacion.alignment = { vertical: 'top', horizontal: 'left', wrapText: true };
    cellExplicacion.border = BORDER_THIN_GRAY;

    currRow += 4;
    wsCambio.getRow(currRow).height = 10;
    currRow++;

    // SECCIÓN 4: REGISTRO DE FIRMAS ELECTRÓNICAS Y AUTORIZACIÓN ADMINISTRATIVA
    wsCambio.mergeCells(`B${currRow}:E${currRow}`);
    const sec4 = wsCambio.getCell(`B${currRow}`);
    sec4.value = '4. REGISTRO DE FIRMAS ELECTRÓNICAS Y AUTORIZACIÓN ADMINISTRATIVA';
    sec4.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
    sec4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    sec4.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
    wsCambio.getRow(currRow).height = 20;
    currRow++;

    const firmas = [
      {
        rol: 'Firma Solicitante',
        nombre: nombrePersonaA,
        fecha: formatearFechaHoraEspanol(documento.personaA.fechaFirma),
        hash: documento.personaA.firma || 'FIRMA_ELECTRONICA_REGISTRADA',
      },
      {
        rol: 'Firma Compañero (Conformidad)',
        nombre: nombrePersonaB,
        fecha: formatearFechaHoraEspanol(documento.personaB.fechaFirma),
        hash: documento.personaB.firma || 'FIRMA_ELECTRONICA_REGISTRADA',
      },
      {
        rol: 'Autorización Administrativa',
        nombre: documento.autorizacionAdmin.adminNombre,
        fecha: formatearFechaHoraEspanol(documento.autorizacionAdmin.fechaAutorizacion),
        hash: documento.autorizacionAdmin.firma || 'FIRMA_ADMINISTRADOR',
      },
    ];

    firmas.forEach((fm) => {
      const r = wsCambio.getRow(currRow);
      r.height = 20;

      const c1 = wsCambio.getCell(`B${currRow}`);
      c1.value = fm.rol;
      c1.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF334155' } };
      c1.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      c1.border = BORDER_THIN_GRAY;
      c1.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c2 = wsCambio.getCell(`C${currRow}`);
      c2.value = fm.nombre;
      c2.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF0F172A' } };
      c2.border = BORDER_THIN_GRAY;
      c2.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };

      const c3 = wsCambio.getCell(`D${currRow}`);
      c3.value = fm.fecha;
      c3.font = { name: 'Calibri', size: 9, color: { argb: 'FF475569' } };
      c3.border = BORDER_THIN_GRAY;
      c3.alignment = { vertical: 'middle', horizontal: 'center' };

      const c4 = wsCambio.getCell(`E${currRow}`);
      c4.value = `[✓] Registrado (${fm.hash.substring(0, 16)}...)`;
      c4.font = { name: 'Calibri', size: 8, color: { argb: 'FF065F46' } };
      c4.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFECFDF5' } };
      c4.border = BORDER_THIN_GRAY;
      c4.alignment = { vertical: 'middle', horizontal: 'center' };

      currRow++;
    });

    // Fila final de aviso
    wsCambio.getRow(currRow).height = 10;
    currRow++;
    wsCambio.mergeCells(`B${currRow}:E${currRow}`);
    const cFooterAviso = wsCambio.getCell(`B${currRow}`);
    cFooterAviso.value = `Documento emitido electrónicamente con validez reglamentaria. Cuadrante mensual actualizado adjunto en la pestaña siguiente ("${mesInfo.nombre}").`;
    cFooterAviso.font = { name: 'Calibri', size: 8, italic: true, color: { argb: 'FF64748B' } };
    cFooterAviso.alignment = { vertical: 'middle', horizontal: 'center' };

    // =========================================================================
    // HOJA 2: "CUADRANTE DEL MES" (Vigente tras la autorización)
    // =========================================================================
    const sheetCuadranteName = `${mesInfo.nombre.split(' ')[0]} ${mesInfo.anio}`;
    const wsCuadrante = workbook.addWorksheet(sheetCuadranteName, {
      pageSetup: {
        paperSize: 9, // A4
        orientation: 'landscape',
        fitToPage: true,
        fitToWidth: 1,
        fitToHeight: 0,
        margins: {
          left: 0.2,
          right: 0.2,
          top: 0.35,
          bottom: 0.35,
          header: 0.2,
          footer: 0.2,
        },
        showGridLines: true,
        printTitlesRow: '4:5',
      },
    });

    if (isUS) {
      // HOJA 2 PARA UNIDAD U.S. (12H)
      generarHojaCuadranteUSParaDocumento(wsCuadrante, cuadrante, servicios, personas, documento, mesInfo, maskOptions);
    } else {
      // HOJA 2 PARA UNIDAD DE GESTIÓN (UG) — PRESERVADA ÍNTEGRAMENTE
      // Ancho de columnas para cuadrante: Nº, ROL, APELLIDOS + días + 5 totales
      const totalCols = 3 + mesInfo.dias + 5;

      // Mapa de patrullas
      const patrullaPorFechaPersona = new Map<string, Patrulla>();
    (patrullas || []).forEach((p) => {
      if (p.estado !== 'CANCELADA') {
        patrullaPorFechaPersona.set(`${p.fecha}_${p.personaId}`, p);
      }
    });

    // Filtrar personas activas ordenadas
    const idsEnCuadrante = new Set<string>();
    servicios.forEach((s) => {
      s.titulares?.rol1?.forEach((t) => {
        if (t?.personaIdReal) idsEnCuadrante.add(t.personaIdReal);
        if (t?.personaIdOriginal) idsEnCuadrante.add(t.personaIdOriginal);
      });
      s.titulares?.rol2?.forEach((t) => {
        if (t?.personaIdReal) idsEnCuadrante.add(t.personaIdReal);
        if (t?.personaIdOriginal) idsEnCuadrante.add(t.personaIdOriginal);
      });
      if (s.imaginarias?.rol1?.personaIdReal) idsEnCuadrante.add(s.imaginarias.rol1.personaIdReal);
      if (s.imaginarias?.rol1?.personaIdOriginal) idsEnCuadrante.add(s.imaginarias.rol1.personaIdOriginal);
      if (s.imaginarias?.rol2?.personaIdReal) idsEnCuadrante.add(s.imaginarias.rol2.personaIdReal);
      if (s.imaginarias?.rol2?.personaIdOriginal) idsEnCuadrante.add(s.imaginarias.rol2.personaIdOriginal);
    });

    let personasActivas = personas.filter((p) => p.activo);
    if (idsEnCuadrante.size > 0) {
      personasActivas = personasActivas.filter((p) => idsEnCuadrante.has(p.id));
    }

    const rol1List = personasActivas
      .filter((p) => p.empleo === 'ROL 1')
      .sort((a, b) => (a.ordenRotacion ?? 999) - (b.ordenRotacion ?? 999) || a.nombre.localeCompare(b.nombre));
    const rol2List = personasActivas
      .filter((p) => p.empleo === 'ROL 2')
      .sort((a, b) => (a.ordenRotacion ?? 999) - (b.ordenRotacion ?? 999) || a.nombre.localeCompare(b.nombre));

    const plantillaOrdenada = [...rol1List, ...rol2List];

    const serviciosPorFecha = new Map<string, ServicioDia>();
    servicios.forEach((s) => serviciosPorFecha.set(s.fecha, s));

    // FILA 1: TÍTULO PRINCIPAL DEL CUADRANTE
    wsCuadrante.mergeCells(1, 1, 1, totalCols);
    const rowTitle = wsCuadrante.getRow(1);
    rowTitle.height = 25;
    const cellTitle = wsCuadrante.getCell(1, 1);
    cellTitle.value = `${NOMBRE_GRUPO_UG} — CUADRANTE MENSUAL DE GUARDIAS — ${mesInfo.nombre.toUpperCase()} (CON CAMBIO APLICADO: ${documento.codigoVerificacion})`;
    cellTitle.font = { name: 'Calibri', size: 11, bold: true, color: { argb: 'FFFFFFFF' } };
    cellTitle.alignment = { vertical: 'middle', horizontal: 'center' };
    cellTitle.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F172A' } };

    // FILA 2: SUBTÍTULO INFORMATIVO
    wsCuadrante.mergeCells(2, 1, 2, totalCols);
    const rowSub = wsCuadrante.getRow(2);
    rowSub.height = 18;
    const cellSub = wsCuadrante.getCell(2, 1);
    cellSub.value = `Ciclo: ${cuadrante.nombre} | Versión vigente tras autorización de cambio | Solicitante: ${nombrePersonaA} ➔ Asume: ${nombrePersonaB} (Fecha: ${formatearFechaEspanol(documento.fechaServicioA)})`;
    cellSub.font = { name: 'Calibri', size: 9, italic: true, color: { argb: 'FFE2E8F0' } };
    cellSub.alignment = { vertical: 'middle', horizontal: 'center' };
    cellSub.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };

    // FILA 3: Separadora
    wsCuadrante.getRow(3).height = 8;

    // FILA 4: CABECERA NÚMEROS DE DÍA
    const rowHeader1 = wsCuadrante.getRow(4);
    rowHeader1.height = 20;

    wsCuadrante.getCell(4, 1).value = 'Nº';
    wsCuadrante.getCell(4, 2).value = 'ROL';
    wsCuadrante.getCell(4, 3).value = 'APELLIDOS / PERSONAL';

    [1, 2, 3].forEach((colIdx) => {
      const cell = wsCuadrante.getCell(4, colIdx);
      cell.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = BORDER_HEADER;
    });

    const isWeekendDay: boolean[] = [];
    const isSpecialDay: boolean[] = [];

    for (let d = 1; d <= mesInfo.dias; d++) {
      const colIdx = 3 + d;
      const fechaStr = `${mesInfo.key}-${d.toString().padStart(2, '0')}`;
      const dateObj = new Date(fechaStr);
      const isWeekend = dateObj.getDay() === 0 || dateObj.getDay() === 6;
      isWeekendDay[d] = isWeekend;

      const diaEsp = getDiaEspecialConfig(fechaStr);
      isSpecialDay[d] = Boolean(diaEsp);

      const cell = wsCuadrante.getCell(4, colIdx);
      cell.value = diaEsp ? `${d}★` : d;
      cell.font = {
        name: 'Calibri',
        size: diaEsp ? 9 : 10,
        bold: true,
        color: { argb: 'FFFFFFFF' },
      };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: {
          argb: diaEsp
            ? 'FF7E22CE' // Púrpura especial
            : isWeekend
            ? 'FFE11D48' // Rojo fines de semana
            : 'FF334155', // Pizarra días ordinarios
        },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = BORDER_HEADER;
    }

    const total1Col = 3 + mesInfo.dias + 1; // TOT. S
    const total2Col = 3 + mesInfo.dias + 2; // TOT. I
    const total3Col = 3 + mesInfo.dias + 3; // TOT. FDS
    const total4Col = 3 + mesInfo.dias + 4; // TOT. PAT.
    const total5Col = 3 + mesInfo.dias + 5; // PTS. ESP.

    wsCuadrante.getCell(4, total1Col).value = 'TOT. S';
    wsCuadrante.getCell(4, total2Col).value = 'TOT. I';
    wsCuadrante.getCell(4, total3Col).value = 'TOT. FDS';
    wsCuadrante.getCell(4, total4Col).value = 'TOT. PAT.';
    wsCuadrante.getCell(4, total5Col).value = 'PTS. ESP.';

    [total1Col, total2Col, total3Col].forEach((c) => {
      const cell = wsCuadrante.getCell(4, c);
      cell.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF1E293B' } };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = BORDER_HEADER;
    });

    const cellPatH = wsCuadrante.getCell(4, total4Col);
    cellPatH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cellPatH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF0F766E' } };
    cellPatH.alignment = { vertical: 'middle', horizontal: 'center' };
    cellPatH.border = BORDER_HEADER;

    const cellEspH = wsCuadrante.getCell(4, total5Col);
    cellEspH.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
    cellEspH.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF6B21A8' } };
    cellEspH.alignment = { vertical: 'middle', horizontal: 'center' };
    cellEspH.border = BORDER_HEADER;

    // FILA 5: CABECERA DÍAS SEMANA (L, M, X, J, V, S, D)
    const rowHeader2 = wsCuadrante.getRow(5);
    rowHeader2.height = 18;

    [1, 2, 3].forEach((colIdx) => {
      const cell = wsCuadrante.getCell(5, colIdx);
      cell.value = '';
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF475569' } };
      cell.border = BORDER_HEADER;
    });

    for (let d = 1; d <= mesInfo.dias; d++) {
      const colIdx = 3 + d;
      const fechaStr = `${mesInfo.key}-${d.toString().padStart(2, '0')}`;
      const dateObj = new Date(fechaStr);
      const diaSemanaIndex = dateObj.getDay();
      const diaSemanaLetra = DIAS_SEMANA_CORTO[diaSemanaIndex];
      const isWeekend = isWeekendDay[d];
      const isEsp = isSpecialDay[d];

      const cell = wsCuadrante.getCell(5, colIdx);
      cell.value = diaSemanaLetra;
      cell.font = {
        name: 'Calibri',
        size: 9,
        bold: true,
        color: {
          argb: isEsp
            ? 'FF581C87'
            : isWeekend
            ? 'FF9F1239'
            : 'FF475569',
        },
      };
      cell.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: {
          argb: isEsp
            ? 'FFF3E8FF'
            : isWeekend
            ? 'FFFFE4E6'
            : 'FFF1F5F9',
        },
      };
      cell.alignment = { vertical: 'middle', horizontal: 'center' };
      cell.border = BORDER_THIN_GRAY;
    }

    [total1Col, total2Col, total3Col, total4Col, total5Col].forEach((c) => {
      const cell = wsCuadrante.getCell(5, c);
      cell.value = '';
      cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
      cell.border = BORDER_HEADER;
    });

    // FILAS DE PERSONAL: CELDAS DE SERVICIO Y DESTACADO VISUAL DEL CAMBIO
    plantillaOrdenada.forEach((persona, idx) => {
      const rowNum = 6 + idx;
      const row = wsCuadrante.getRow(rowNum);
      row.height = 19;

      const rolTexto = getRolUG(persona.empleo);
      const apellidoTexto = getApellidoUGMasked(persona, { ...maskOptions, targetPersonaId: persona.id });
      const isRol1 = persona.empleo === 'ROL 1';

      // Nº
      const cellNum = wsCuadrante.getCell(rowNum, 1);
      cellNum.value = idx + 1;
      cellNum.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF64748B' } };
      cellNum.alignment = { vertical: 'middle', horizontal: 'center' };
      cellNum.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF8FAFC' } };
      cellNum.border = BORDER_THIN_GRAY;

      // ROL
      const cellRol = wsCuadrante.getCell(rowNum, 2);
      cellRol.value = rolTexto;
      cellRol.font = {
        name: 'Calibri',
        size: 9,
        bold: true,
        color: { argb: isRol1 ? 'FF1E40AF' : 'FF065F46' },
      };
      cellRol.alignment = { vertical: 'middle', horizontal: 'center' };
      cellRol.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: isRol1 ? 'FFDBEAFE' : 'FFD1FAE5' },
      };
      cellRol.border = BORDER_THIN_GRAY;

      // APELLIDOS
      const cellNom = wsCuadrante.getCell(rowNum, 3);
      cellNom.value = apellidoTexto;
      cellNom.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF0F172A' } };
      cellNom.alignment = { vertical: 'middle', horizontal: 'left', indent: 1 };
      cellNom.fill = {
        type: 'pattern',
        pattern: 'solid',
        fgColor: { argb: idx % 2 === 0 ? 'FFFFFFFF' : 'FFF8FAFC' },
      };
      cellNom.border = BORDER_THIN_GRAY;

      let totalServMes = 0;
      let totalImagMes = 0;
      let totalFdsMes = 0;
      let totalPatrullasMes = 0;
      let totalPuntosEspMes = 0;

      for (let d = 1; d <= mesInfo.dias; d++) {
        const colIdx = 3 + d;
        const fechaStr = `${mesInfo.key}-${d.toString().padStart(2, '0')}`;
        const srv = serviciosPorFecha.get(fechaStr);
        const estado = getEstadoPersonaEnServicio(srv, persona.id);
        const patrullaPersona = patrullaPorFechaPersona.get(`${fechaStr}_${persona.id}`);
        const diaEsp = getDiaEspecialConfig(fechaStr);

        // Comprobar si esta celda corresponde al cambio autorizado
        const esDiaCambioPrincipal = fechaStr === documento.fechaServicioA;
        const esPersonaAfectadaPrincipal =
          persona.id === documento.personaA.id || persona.id === documento.personaB.id;
        const esCeldaCambioPrincipal = esDiaCambioPrincipal && esPersonaAfectadaPrincipal;

        const esDiaCambioDevolucion = Boolean(documento.fechaServicioB && fechaStr === documento.fechaServicioB);
        const esCeldaCambioDevolucion = esDiaCambioDevolucion && esPersonaAfectadaPrincipal;

        const esCeldaModificadaAutorizada = esCeldaCambioPrincipal || esCeldaCambioDevolucion;

        const cellDia = wsCuadrante.getCell(rowNum, colIdx);
        cellDia.alignment = { vertical: 'middle', horizontal: 'center' };
        cellDia.border = esCeldaModificadaAutorizada ? BORDER_CAMBIO_DESTACADO : BORDER_THIN_GRAY;

        if (estado === 'S') {
          totalServMes++;
          if (srv?.esFinDeSemana) totalFdsMes++;
          if (diaEsp) totalPuntosEspMes += diaEsp.puntos;

          if (diaEsp) {
            cellDia.value = esCeldaModificadaAutorizada ? 'S★*' : 'S★';
            cellDia.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FFFFFFFF' } };
            cellDia.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: 'FF7E22CE' },
            };
          } else {
            cellDia.value = esCeldaModificadaAutorizada ? 'S*' : 'S';
            cellDia.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
            cellDia.fill = {
              type: 'pattern',
              pattern: 'solid',
              fgColor: { argb: esCeldaModificadaAutorizada ? 'FF1D4ED8' : 'FF2563EB' },
            };
          }
        } else if (estado === 'S_CEDIDO') {
          cellDia.value = esCeldaModificadaAutorizada ? 'S(C)*' : 'S(C)';
          cellDia.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF0369A1' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE0F2FE' }, // Celeste suave
          };
        } else if (estado === 'COBERTURA') {
          totalServMes++;
          if (srv?.esFinDeSemana) totalFdsMes++;
          if (diaEsp) totalPuntosEspMes += diaEsp.puntos;

          cellDia.value = 'C';
          cellDia.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FF059669' },
          };
        } else if (estado === 'BAJA') {
          cellDia.value = 'B';
          cellDia.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFE11D48' },
          };
        } else if (estado === 'I') {
          totalImagMes++;

          cellDia.value = esCeldaModificadaAutorizada ? 'I*' : 'I';
          cellDia.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: esCeldaModificadaAutorizada ? 'FFD97706' : 'FFF59E0B' },
          };
        } else if (estado === 'I_CEDIDO') {
          cellDia.value = esCeldaModificadaAutorizada ? 'I(C)*' : 'I(C)';
          cellDia.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF92400E' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFFEF3C7' },
          };
        } else if (patrullaPersona) {
          totalPatrullasMes++;
          const esPatrullaModificada = esCeldaCambioPrincipal && documento.tipoCambio === 'PATRULLA';
          cellDia.value = esPatrullaModificada ? 'P*' : 'P';
          cellDia.font = { name: 'Calibri', size: 10, bold: true, color: { argb: 'FFFFFFFF' } };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: esPatrullaModificada ? 'FF0F766E' : 'FF0D9488' },
          };
        } else {
          // L = LIBRE / DESCANSO
          cellDia.value = 'L';
          const isWeekend = isWeekendDay[d];
          cellDia.font = {
            name: 'Calibri',
            size: 8,
            color: { argb: isWeekend ? 'FF94A3B8' : 'FFCBD5E1' },
          };
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: isWeekend ? 'FFFFF1F2' : 'FFFFFFFF' },
          };
        }

        // Si es la celda modificada autorizada, resaltar sutilmente el fondo si estaba libre o cedido
        if (esCeldaModificadaAutorizada && !patrullaPersona && (estado === 'L' || estado === 'S_CEDIDO' || estado === 'I_CEDIDO')) {
          cellDia.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFFEF3C7' }, // Fondo ámbar muy suave
          };
        }
      }

      // TOTALES MENSUALES
      const cTotS = wsCuadrante.getCell(rowNum, total1Col);
      cTotS.value = totalServMes;
      cTotS.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF1E40AF' } };
      cTotS.alignment = { vertical: 'middle', horizontal: 'center' };
      cTotS.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFEFF6FF' } };
      cTotS.border = BORDER_THIN_GRAY;

      const cTotI = wsCuadrante.getCell(rowNum, total2Col);
      cTotI.value = totalImagMes;
      cTotI.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF92400E' } };
      cTotI.alignment = { vertical: 'middle', horizontal: 'center' };
      cTotI.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
      cTotI.border = BORDER_THIN_GRAY;

      const cTotFds = wsCuadrante.getCell(rowNum, total3Col);
      cTotFds.value = totalFdsMes;
      cTotFds.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF9F1239' } };
      cTotFds.alignment = { vertical: 'middle', horizontal: 'center' };
      cTotFds.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFFE4E6' } };
      cTotFds.border = BORDER_THIN_GRAY;

      const cTotPat = wsCuadrante.getCell(rowNum, total4Col);
      cTotPat.value = totalPatrullasMes;
      cTotPat.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF0F766E' } };
      cTotPat.alignment = { vertical: 'middle', horizontal: 'center' };
      cTotPat.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFCCFBF1' } };
      cTotPat.border = BORDER_THIN_GRAY;

      const cTotEsp = wsCuadrante.getCell(rowNum, total5Col);
      cTotEsp.value = totalPuntosEspMes;
      cTotEsp.font = { name: 'Calibri', size: 9, bold: true, color: { argb: 'FF6B21A8' } };
      cTotEsp.alignment = { vertical: 'middle', horizontal: 'center' };
      cTotEsp.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF3E8FF' } };
      cTotEsp.border = BORDER_THIN_GRAY;
    });

    // LEYENDA DEL CUADRANTE AL PIE
    const filaLeyenda = 6 + plantillaOrdenada.length + 1;
    wsCuadrante.mergeCells(filaLeyenda, 1, filaLeyenda, totalCols);
    const cellLeyenda = wsCuadrante.getCell(filaLeyenda, 1);
    cellLeyenda.value = `LEYENDA: S = Guardia 24h Activa (Azul) | S* = Asignación Resultante de Cambio Autorizado (Borde Dorado) | S(C) = Servicio Cedido por Permuta | I = Imaginaria 24h (Ámbar) | P = Patrulla U.G. (Verde Azulado) | C = Cobertura (Esmeralda) | B = Ausencia Cubierta (Rojo) | L = Libre (Gris)`;
    cellLeyenda.font = { name: 'Calibri', size: 8, italic: true, color: { argb: 'FF334155' } };
    cellLeyenda.alignment = { vertical: 'middle', horizontal: 'center' };
    cellLeyenda.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF1F5F9' } };
    cellLeyenda.border = BORDER_HEADER;
    wsCuadrante.getRow(filaLeyenda).height = 18;

    // Fila adicional de aviso específico del cambio en el cuadrante
    const filaNotaCambio = filaLeyenda + 1;
    wsCuadrante.mergeCells(filaNotaCambio, 1, filaNotaCambio, totalCols);
    const cellNotaCambio = wsCuadrante.getCell(filaNotaCambio, 1);
    cellNotaCambio.value = `★ NOTA: Este cuadrante refleja la situación vigente tras autorizar el cambio Ref. ${documento.codigoVerificacion} (${nombrePersonaA} ➔ ${nombrePersonaB}, ${formatearFechaEspanol(documento.fechaServicioA)}). Personal puede utilizar este Excel como sustitución inmediata del cuadrante anterior.`;
    cellNotaCambio.font = { name: 'Calibri', size: 8, bold: true, color: { argb: 'FF92400E' } };
    cellNotaCambio.alignment = { vertical: 'middle', horizontal: 'center' };
    cellNotaCambio.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFFEF3C7' } };
    cellNotaCambio.border = BORDER_THIN_GRAY;
    wsCuadrante.getRow(filaNotaCambio).height = 18;

    // Dimensiones de columnas del cuadrante
    wsCuadrante.getColumn(1).width = 4.5; // Nº
    wsCuadrante.getColumn(2).width = 8;   // ROL
    wsCuadrante.getColumn(3).width = 24;  // APELLIDOS
    for (let d = 1; d <= mesInfo.dias; d++) {
      wsCuadrante.getColumn(3 + d).width = 4.5;
    }
    wsCuadrante.getColumn(total1Col).width = 7.5; // TOT. S
    wsCuadrante.getColumn(total2Col).width = 7.5; // TOT. I
    wsCuadrante.getColumn(total3Col).width = 7.5; // TOT. FDS
    wsCuadrante.getColumn(total4Col).width = 7.5; // TOT. PAT.
    wsCuadrante.getColumn(total5Col).width = 7.5; // PTS. ESP.
    }

    // =========================================================================
    // 3. GENERAR BUFFER Y BASE64
    // =========================================================================
    // Nombre del archivo: Cambio_Cuadrante_[MES]_[AÑO]_[ID_CAMBIO].xlsx
    const mesLimpio = mesInfo.nombre.split(' ')[0].replace(/[^a-zA-Z0-9]/g, '');
    const anioLimpio = mesInfo.anio.toString();
    const idLimpio = (documento.codigoVerificacion || documento.id).replace(/[^a-zA-Z0-9_-]/g, '_');
    const filename = `Cambio_Cuadrante_${mesLimpio}_${anioLimpio}_${idLimpio}.xlsx`;

    const buffer = await workbook.xlsx.writeBuffer();
    const base64 = arrayBufferToBase64(buffer);

    return {
      success: true,
      message: `Excel generado con éxito: ${filename}`,
      filename,
      buffer,
      base64,
      mesNombre: mesInfo.nombre,
      documento,
    };
  } catch (error: any) {
    console.error('[DocumentoCambioExcel] Error al generar el Excel del cambio:', error);
    return {
      success: false,
      message: error?.message || 'No se pudo generar el documento Excel.',
    };
  }
};

/**
 * Genera y dispara la descarga en el navegador del Excel del cambio.
 * Preserva compatibilidad total con llamadas existentes en la aplicación.
 */
export const generarYDescargarDocumentoCambioExcel = async (
  documento: DocumentoCambioFirmado,
  opciones?: {
    cuadranteProp?: CuadranteMaestro;
    serviciosProp?: ServicioDia[];
    personasProp?: Persona[];
    maskOptions?: MaskNombreOptions;
  }
): Promise<{ success: boolean; message: string; filename?: string }> => {
  const res = await generarDocumentoCambioExcelData(documento, opciones);
  if (!res.success || !res.buffer || !res.filename) {
    return { success: false, message: res.message || 'Error al generar el Excel.' };
  }

  try {
    if (typeof window !== 'undefined' && typeof document !== 'undefined') {
      const blob = new Blob([res.buffer], {
        type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      });
      const url = window.URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = res.filename;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
      window.URL.revokeObjectURL(url);
    }
    return {
      success: true,
      message: `Documento Excel descargado exitosamente: ${res.filename}`,
      filename: res.filename,
    };
  } catch (err: any) {
    return {
      success: false,
      message: err.message || 'Error al descargar el archivo en el navegador.',
    };
  }
};
