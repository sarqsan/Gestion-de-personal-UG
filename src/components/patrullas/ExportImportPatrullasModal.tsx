import React, { useMemo, useRef, useState } from 'react';
import { Persona } from '../../types';
import { Patrulla } from '../../types/patrullaTypes';
import {
  analizarArchivoImportacionPatrullas,
  descargarArchivoJSON,
  exportarPatrullasAJSON,
  importarPatrullasDesdeJSON,
  ModoImportacionPatrullas,
  ResultadoImportacionPatrullas,
} from '../../services/patrullaExportImportService';
import {
  AlertTriangle,
  CheckCircle2,
  Copy,
  Download,
  FileJson,
  Loader2,
  Upload,
  X,
} from 'lucide-react';

interface ExportImportPatrullasModalProps {
  isOpen: boolean;
  initialTab: 'exportar' | 'importar';
  onClose: () => void;
  patrullas: Patrulla[];
  personas: Persona[];
  cuenta?: any;
  adminInfo: { uid: string; nombre: string; rol?: string };
  onSuccess: () => Promise<void> | void;
}

export const ExportImportPatrullasModal: React.FC<ExportImportPatrullasModalProps> = ({
  isOpen,
  initialTab,
  onClose,
  patrullas,
  personas,
  cuenta,
  adminInfo,
  onSuccess,
}) => {
  const [tab, setTab] = useState<'exportar' | 'importar'>(initialTab);
  const [exportando, setExportando] = useState(false);
  const [copiado, setCopiado] = useState(false);
  const [exportMsg, setExportMsg] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);

  const [rawJson, setRawJson] = useState('');
  const [archivoNombre, setArchivoNombre] = useState<string | null>(null);
  const [modoImportacion, setModoImportacion] =
    useState<ModoImportacionPatrullas>('OMITIR_EXISTENTES');
  const [importando, setImportando] = useState(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [resultadoImport, setResultadoImport] =
    useState<ResultadoImportacionPatrullas | null>(null);

  const fileInputRef = useRef<HTMLInputElement | null>(null);

  const statsLocales = useMemo(() => {
    if (patrullas.length === 0) {
      return { total: 0, minSec: 0, maxSec: 0, minFecha: '-', maxFecha: '-' };
    }
    const ordenadas = [...patrullas].sort((a, b) => a.numeroSecuencial - b.numeroSecuencial);
    const fechas = ordenadas.map((p) => p.fecha).sort();
    return {
      total: ordenadas.length,
      minSec: ordenadas[0].numeroSecuencial,
      maxSec: ordenadas[ordenadas.length - 1].numeroSecuencial,
      minFecha: fechas[0] || '-',
      maxFecha: fechas[fechas.length - 1] || '-',
    };
  }, [patrullas]);

  const analisis = useMemo(() => {
    if (!rawJson.trim()) return null;
    return analizarArchivoImportacionPatrullas(rawJson, {
      personasDestino: personas,
      patrullasExistentes: patrullas,
    });
  }, [rawJson, personas, patrullas]);

  if (!isOpen) return null;

  const handleDescargarExport = async () => {
    setExportando(true);
    setExportError(null);
    setExportMsg(null);
    try {
      const { jsonString, filename, payload } = await exportarPatrullasAJSON({
        cuenta,
        adminInfo,
      });
      descargarArchivoJSON(jsonString, filename);
      setExportMsg(
        `Archivo "${filename}" generado con ${payload.totalPatrullas} patrulla(s) en formato JSON (${payload.formato}).`
      );
    } catch (err: any) {
      setExportError(err?.message || 'No se pudo exportar el archivo JSON de patrullas.');
    } finally {
      setExportando(false);
    }
  };

  const handleCopiarExport = async () => {
    setExportando(true);
    setExportError(null);
    setExportMsg(null);
    try {
      const { jsonString, payload } = await exportarPatrullasAJSON({
        cuenta,
        adminInfo,
      });
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(jsonString);
        setCopiado(true);
        setTimeout(() => setCopiado(false), 2500);
        setExportMsg(
          `JSON con ${payload.totalPatrullas} patrulla(s) copiado al portapapeles.`
        );
      } else {
        setExportError(
          'El portapapeles no está disponible en este navegador. Usa la descarga de archivo .json.'
        );
      }
    } catch (err: any) {
      setExportError(err?.message || 'No se pudo copiar el JSON de patrullas.');
    } finally {
      setExportando(false);
    }
  };

  const handleSeleccionArchivo = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setImportError(null);
    setResultadoImport(null);
    setArchivoNombre(file.name);
    try {
      const text = await file.text();
      setRawJson(text);
    } catch {
      setImportError('No se pudo leer el archivo seleccionado.');
    }
  };

  const handleEjecutarImportacion = async () => {
    if (!analisis?.valido) return;
    setImportando(true);
    setImportError(null);
    setResultadoImport(null);
    try {
      const res = await importarPatrullasDesdeJSON({
        rawText: rawJson,
        modo: modoImportacion,
        personasDestino: personas,
        cuenta,
        adminInfo,
      });
      setResultadoImport(res);
      await onSuccess();
    } catch (err: any) {
      setImportError(err?.message || 'Error al importar las patrullas.');
    } finally {
      setImportando(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm animate-fade-in">
      <div className="w-full max-w-2xl rounded-2xl border border-slate-200 bg-white shadow-2xl dark:border-slate-800 dark:bg-slate-900 overflow-hidden flex flex-col max-h-[90vh]">
        {/* Cabecera */}
        <div className="flex items-center justify-between border-b border-slate-200 px-6 py-4 bg-slate-50 dark:border-slate-800 dark:bg-slate-950">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-indigo-600 text-white shadow-md">
              <FileJson className="h-5 w-5" />
            </div>
            <div>
              <h3 className="text-base font-bold text-slate-900 dark:text-slate-100">
                Exportar / Importar Patrullas (JSON)
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Intercambio portátil de patrullas en formato JSON estructurado
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-2 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-slate-800 dark:hover:text-slate-200"
          >
            <X className="h-5 w-5" />
          </button>
        </div>

        {/* Selector de pestaña */}
        <div className="flex border-b border-slate-200 bg-slate-50/60 px-6 pt-3 gap-2 dark:border-slate-800 dark:bg-slate-950/60">
          <button
            type="button"
            onClick={() => {
              setTab('exportar');
              setExportError(null);
            }}
            className={`flex items-center gap-2 rounded-t-xl px-4 py-2 text-xs font-bold border-b-2 transition ${
              tab === 'exportar'
                ? 'border-indigo-600 bg-white text-indigo-700 dark:bg-slate-900 dark:text-indigo-300'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400'
            }`}
          >
            <Download className="h-3.5 w-3.5" />
            <span>Exportar Patrullas</span>
          </button>
          <button
            type="button"
            onClick={() => {
              setTab('importar');
              setImportError(null);
            }}
            className={`flex items-center gap-2 rounded-t-xl px-4 py-2 text-xs font-bold border-b-2 transition ${
              tab === 'importar'
                ? 'border-indigo-600 bg-white text-indigo-700 dark:bg-slate-900 dark:text-indigo-300'
                : 'border-transparent text-slate-500 hover:text-slate-800 dark:text-slate-400'
            }`}
          >
            <Upload className="h-3.5 w-3.5" />
            <span>Importar Patrullas</span>
          </button>
        </div>

        {/* Contenido */}
        <div className="flex-1 overflow-y-auto p-6 space-y-5">
          {tab === 'exportar' ? (
            <>
              <div className="rounded-xl border border-slate-200 bg-slate-50 p-4 dark:border-slate-800 dark:bg-slate-950/60 space-y-2">
                <div className="text-xs font-bold text-slate-800 dark:text-slate-200">
                  Resumen de patrullas disponibles para exportar
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-3 gap-3 pt-1 text-xs">
                  <div className="rounded-lg bg-white p-2.5 border border-slate-200 dark:bg-slate-900 dark:border-slate-800">
                    <div className="text-[10px] text-slate-400">Total patrullas</div>
                    <div className="text-base font-black text-slate-900 dark:text-slate-100">
                      {statsLocales.total}
                    </div>
                  </div>
                  <div className="rounded-lg bg-white p-2.5 border border-slate-200 dark:bg-slate-900 dark:border-slate-800">
                    <div className="text-[10px] text-slate-400">Rango secuencial</div>
                    <div className="text-sm font-black text-indigo-600 dark:text-indigo-400">
                      {statsLocales.total > 0
                        ? `#${statsLocales.minSec} – #${statsLocales.maxSec}`
                        : 'Sin registros'}
                    </div>
                  </div>
                  <div className="col-span-2 sm:col-span-1 rounded-lg bg-white p-2.5 border border-slate-200 dark:bg-slate-900 dark:border-slate-800">
                    <div className="text-[10px] text-slate-400">Periodo</div>
                    <div className="text-xs font-bold text-slate-700 dark:text-slate-300 mt-0.5">
                      {statsLocales.total > 0
                        ? `${statsLocales.minFecha} → ${statsLocales.maxFecha}`
                        : '—'}
                    </div>
                  </div>
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 pt-1 leading-relaxed">
                  Se generará un archivo <strong>.json</strong> con el esquema nativo{' '}
                  <code className="rounded bg-slate-200/70 px-1 py-0.5 text-[10px] dark:bg-slate-800">
                    PATRULLAS_EXPORT_V1
                  </code>{' '}
                  (incluye numeración secuencial, fechas, horarios, estados, sustituciones y
                  observaciones), listo para importarse en otra copia de la aplicación.
                </p>
              </div>

              {exportError && (
                <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{exportError}</span>
                </div>
              )}

              {exportMsg && (
                <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                  <span>{exportMsg}</span>
                </div>
              )}

              <div className="flex flex-wrap items-center justify-end gap-2 pt-2">
                <button
                  type="button"
                  disabled={exportando}
                  onClick={handleCopiarExport}
                  className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-4 py-2.5 text-xs font-bold text-slate-700 hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200 transition"
                >
                  {copiado ? (
                    <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                  ) : (
                    <Copy className="h-4 w-4" />
                  )}
                  <span>{copiado ? 'JSON Copiado' : 'Copiar JSON'}</span>
                </button>

                <button
                  type="button"
                  disabled={exportando}
                  onClick={handleDescargarExport}
                  className="flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50 shadow-md transition"
                >
                  {exportando ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Download className="h-4 w-4" />
                  )}
                  <span>Descargar archivo .json</span>
                </button>
              </div>
            </>
          ) : (
            <>
              {/* Selector de archivo o pegado directo */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <label className="text-xs font-bold text-slate-800 dark:text-slate-200">
                    1. Selecciona el archivo .json o pega el JSON exportado
                  </label>
                  <input
                    ref={fileInputRef}
                    type="file"
                    accept=".json,application/json"
                    onChange={handleSeleccionArchivo}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    className="flex items-center gap-1.5 rounded-xl border border-indigo-200 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-700 hover:bg-indigo-100 dark:border-indigo-900 dark:bg-indigo-950/60 dark:text-indigo-300 transition"
                  >
                    <Upload className="h-3.5 w-3.5" />
                    <span>{archivoNombre ? `Archivo: ${archivoNombre}` : 'Elegir archivo .json'}</span>
                  </button>
                </div>

                <textarea
                  rows={5}
                  value={rawJson}
                  onChange={(e) => {
                    setRawJson(e.target.value);
                    setImportError(null);
                    setResultadoImport(null);
                  }}
                  placeholder='Pega aquí el contenido JSON exportado (formato PATRULLAS_EXPORT_V1, lista JSON [...] o respaldo operativo)...'
                  className="w-full rounded-xl border border-slate-300 bg-white p-3 font-mono text-[11px] text-slate-800 focus:border-indigo-500 focus:outline-none dark:border-slate-700 dark:bg-slate-950 dark:text-slate-200"
                />
              </div>

              {/* Previsualización / Validación */}
              {analisis && (
                <div
                  className={`rounded-xl border p-4 space-y-3 text-xs ${
                    analisis.valido
                      ? 'border-emerald-200 bg-emerald-50/70 dark:border-emerald-900/50 dark:bg-emerald-950/20'
                      : 'border-red-200 bg-red-50/70 dark:border-red-900/50 dark:bg-red-950/20'
                  }`}
                >
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2 font-bold">
                      {analisis.valido ? (
                        <>
                          <CheckCircle2 className="h-4 w-4 text-emerald-600" />
                          <span className="text-emerald-800 dark:text-emerald-300">
                            Archivo validado correctamente ({analisis.formatoDetectado})
                          </span>
                        </>
                      ) : (
                        <>
                          <AlertTriangle className="h-4 w-4 text-red-600" />
                          <span className="text-red-800 dark:text-red-300">
                            Se detectaron errores en el JSON
                          </span>
                        </>
                      )}
                    </div>
                    {analisis.resumen.secuencialMin !== null && (
                      <span className="rounded-full bg-white/80 px-2.5 py-0.5 text-[10px] font-black text-slate-700 dark:bg-slate-900 dark:text-slate-300">
                        #{analisis.resumen.secuencialMin} – #{analisis.resumen.secuencialMax}
                      </span>
                    )}
                  </div>

                  {analisis.valido && (
                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
                      <div className="rounded-lg bg-white p-2 border border-emerald-100 dark:bg-slate-900 dark:border-slate-800">
                        <div className="text-[10px] text-slate-400">En archivo</div>
                        <div className="font-black text-slate-900 dark:text-slate-100">
                          {analisis.resumen.totalEnArchivo}
                        </div>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-emerald-100 dark:bg-slate-900 dark:border-slate-800">
                        <div className="text-[10px] text-slate-400">Nuevas</div>
                        <div className="font-black text-emerald-600">
                          {analisis.resumen.nuevasPorId}
                        </div>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-emerald-100 dark:bg-slate-900 dark:border-slate-800">
                        <div className="text-[10px] text-slate-400">Ya existentes</div>
                        <div className="font-black text-amber-600">
                          {analisis.resumen.existentesPorId +
                            analisis.resumen.conflictosSecuencialOtroId}
                        </div>
                      </div>
                      <div className="rounded-lg bg-white p-2 border border-emerald-100 dark:bg-slate-900 dark:border-slate-800">
                        <div className="text-[10px] text-slate-400">Emparejadas</div>
                        <div className="font-black text-indigo-600">
                          {analisis.resumen.personasReasignadasPorNombre}
                        </div>
                      </div>
                    </div>
                  )}

                  {analisis.errores.length > 0 && (
                    <ul className="list-disc pl-4 space-y-1 text-red-700 dark:text-red-300">
                      {analisis.errores.slice(0, 6).map((err, i) => (
                        <li key={i}>{err}</li>
                      ))}
                      {analisis.errores.length > 6 && (
                        <li>... y {analisis.errores.length - 6} error(es) más.</li>
                      )}
                    </ul>
                  )}

                  {analisis.advertencias.length > 0 && (
                    <ul className="list-disc pl-4 space-y-1 text-[11px] text-amber-700 dark:text-amber-300">
                      {analisis.advertencias.map((adv, i) => (
                        <li key={i}>{adv}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              {/* Modo de importación */}
              {analisis?.valido && (
                <div className="space-y-2">
                  <div className="text-xs font-bold text-slate-800 dark:text-slate-200">
                    2. Modo ante patrullas ya existentes
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
                    <label
                      className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition ${
                        modoImportacion === 'OMITIR_EXISTENTES'
                          ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30'
                          : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <input
                        type="radio"
                        name="modoImportacion"
                        checked={modoImportacion === 'OMITIR_EXISTENTES'}
                        onChange={() => setModoImportacion('OMITIR_EXISTENTES')}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="font-bold text-slate-900 dark:text-slate-100">
                          Omitir existentes (Recomendado)
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Añade solo las patrullas nuevas y conserva intactas las actuales.
                        </div>
                      </div>
                    </label>

                    <label
                      className={`flex items-start gap-2.5 rounded-xl border p-3 cursor-pointer transition ${
                        modoImportacion === 'ACTUALIZAR_EXISTENTES'
                          ? 'border-indigo-500 bg-indigo-50/60 dark:bg-indigo-950/30'
                          : 'border-slate-200 dark:border-slate-800'
                      }`}
                    >
                      <input
                        type="radio"
                        name="modoImportacion"
                        checked={modoImportacion === 'ACTUALIZAR_EXISTENTES'}
                        onChange={() => setModoImportacion('ACTUALIZAR_EXISTENTES')}
                        className="mt-0.5"
                      />
                      <div>
                        <div className="font-bold text-slate-900 dark:text-slate-100">
                          Actualizar existentes
                        </div>
                        <div className="text-[11px] text-slate-500">
                          Añade las nuevas y actualiza las que coincidan en ID o número secuencial.
                        </div>
                      </div>
                    </label>
                  </div>
                </div>
              )}

              {importError && (
                <div className="flex items-start gap-2 rounded-xl border border-red-200 bg-red-50 p-3 text-xs text-red-700 dark:border-red-900/50 dark:bg-red-950/30 dark:text-red-300">
                  <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
                  <span className="whitespace-pre-line">{importError}</span>
                </div>
              )}

              {resultadoImport && (
                <div className="flex items-start gap-2 rounded-xl border border-emerald-200 bg-emerald-50 p-3.5 text-xs text-emerald-800 dark:border-emerald-900/50 dark:bg-emerald-950/30 dark:text-emerald-300">
                  <CheckCircle2 className="h-4 w-4 shrink-0 mt-0.5" />
                  <div className="space-y-1">
                    <div className="font-bold">
                      Importación completada: {resultadoImport.importadas} nuevas,{' '}
                      {resultadoImport.actualizadas} actualizadas, {resultadoImport.omitidas}{' '}
                      omitidas.
                    </div>
                    <div className="text-[11px]">
                      Contador secuencial actualizado hasta #{resultadoImport.nuevoUltimoSecuencial}.
                      {!resultadoImport.persistidoEnFirestore &&
                        ' (Modo preview de solo lectura: aplicado en memoria local de esta sesión; en producción se guarda en Firestore).'}
                    </div>
                  </div>
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={onClose}
                  className="rounded-xl border border-slate-200 px-4 py-2 text-xs font-bold text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:text-slate-300 dark:hover:bg-slate-800"
                >
                  Cerrar
                </button>
                <button
                  type="button"
                  disabled={!analisis?.valido || importando}
                  onClick={handleEjecutarImportacion}
                  className="flex items-center gap-2 rounded-xl bg-indigo-600 px-5 py-2 text-xs font-bold text-white hover:bg-indigo-700 disabled:opacity-50 shadow-md transition"
                >
                  {importando ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Upload className="h-4 w-4" />
                  )}
                  <span>Confirmar Importación</span>
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
