import React, { useState, useEffect } from 'react';
import { Header } from '../common/Header';
import { Sidebar, AdminTab } from '../common/Sidebar';
import { MobileNav } from '../common/MobileNav';
import { Persona, Cuenta, AuditLog, StatsPersonal, RolUsuario, TipoServicio, SolicitudCambio } from '../../types';
import { SolicitudAusenciaUS } from '../../types/usTypes';
import {
  getPersonas,
  crearPersona,
  actualizarPersona,
  toggleEstadoPersona,
  eliminarPersona,
  calcularStats,
  syncDirectorioOperativo,
} from '../../services/personasService';
import {
  getCuentas,
  crearCuenta,
  modificarCuenta,
  eliminarCuenta,
  toggleEstadoCuenta,
  buildUsuarioPortalCredentials,
} from '../../services/cuentasService';
import { subscribeSolicitudesCambio } from '../../services/cambiosService';
import { subscribeAusenciasUS } from '../../services/ausenciasUSService';
import { getAuditLogs, registrarAccionAudit } from '../../services/auditService';
import { useAuth } from '../../firebase/context';
import { PersonaFormModal } from '../personal/PersonaFormModal';
import {
  Shield,
  X,
  LayoutDashboard,
  CalendarDays,
  FileCheck,
  Users,
  KeyRound,
  History,
  FileSpreadsheet,
  Settings,
  ChevronRight,
  Database,
  BellRing,
  Send,
} from 'lucide-react';

// Pages
import { AdminDashboardPage } from '../../pages/AdminDashboardPage';
import { PersonalPage } from '../../pages/PersonalPage';
import { PersonaDetailPage } from '../../pages/PersonaDetailPage';
import { CuadrantesPage } from '../../pages/CuadrantesPage';
import { CuentasPage } from '../../pages/CuentasPage';
import { HistorialPage } from '../../pages/HistorialPage';
import { ImportarExcelPage } from '../../pages/ImportarExcelPage';
import { ConfiguracionPage } from '../../pages/ConfiguracionPage';
import { ProximamentePage } from '../../pages/ProximamentePage';
import { DocumentosCambioSection } from '../cambios/DocumentosCambioSection';
import { PatrullasModule } from '../patrullas/PatrullasModule';
import { RespaldosModuleView } from '../backups/RespaldosModuleView';
import { asegurarBackupDiario } from '../../services/backupRestoreService';
import { AvisoProgramadoCuadrantesModal } from '../configuracion/AvisoProgramadoCuadrantesModal';
import {
  getAvisoProgramadoConfig,
  getSlotsCompletadosLocal,
  mostrarNotificacionLocalAviso,
} from '../../services/emailAvisoManualService';
import {
  EmailProgramacionConfig,
  evaluarAvisoProgramadoPendiente,
} from '../../services/emailProgramacionScheduleHelper';

export const AdminLayout: React.FC = () => {
  const { currentCuenta, verComoUsuario } = useAuth();
  const [activeTab, setActiveTab] = useState<AdminTab>('inicio');
  const [selectedPersona, setSelectedPersona] = useState<Persona | null>(null);
  const [grupoActiva, setGrupoActiva] = useState<TipoServicio>('GUARDIA');
  const [pendingSolicitudIdToOpen, setPendingSolicitudIdToOpen] = useState<string | null>(null);
  const [isMobileDrawerOpen, setIsMobileDrawerOpen] = useState(false);

  // Data states
  const [personas, setPersonas] = useState<Persona[]>([]);
  const [cuentas, setCuentas] = useState<Cuenta[]>([]);
  const [auditLogs, setAuditLogs] = useState<AuditLog[]>([]);
  const [solicitudesCambio, setSolicitudesCambio] = useState<SolicitudCambio[]>([]);
  const [solicitudesAusenciaUS, setSolicitudesAusenciaUS] = useState<SolicitudAusenciaUS[]>([]);
  const [loading, setLoading] = useState(true);

  // Modal for new persona from top action
  const [isNewPersonaModalOpen, setIsNewPersonaModalOpen] = useState(false);

  // Estado global de aviso programado de envío de cuadrantes (UG + US)
  const [avisoPendiente, setAvisoPendiente] = useState<{
    config: EmailProgramacionConfig;
    slotKey: string;
    descripcionHorario: string | null;
    esAvisoAtrasado: boolean;
  } | null>(null);
  const [mostrarModalAviso, setMostrarModalAviso] = useState(false);
  const slotsPospuestosRef = React.useRef<Set<string>>(new Set());
  const slotsNotificadosRef = React.useRef<Set<string>>(new Set());
  const lastDirectorioDigestRef = React.useRef<string>('');
  const backupDiarioCheckedRef = React.useRef<boolean>(false);

  const fetchAllData = async () => {
    try {
      const [fetchedPersonas, fetchedCuentas, fetchedLogs] = await Promise.all([
        getPersonas(),
        getCuentas(),
        getAuditLogs({ maxResults: 100 }),
      ]);
      setPersonas(fetchedPersonas);
      setCuentas(fetchedCuentas);
      setAuditLogs(fetchedLogs);

      if (fetchedPersonas.length > 0) {
        const digest = fetchedPersonas
          .map(
            (p) =>
              `${p.id}:${p.nombre}:${p.empleo}:${p.grupo}:${p.tipoServicio || ''}:${p.activo !== false}:${p.ordenRotacion ?? 9999}:${p.cicloId || ''}`
          )
          .sort()
          .join('|');
        let storedDigest = '';
        try {
          if (typeof sessionStorage !== 'undefined') {
            storedDigest = sessionStorage.getItem('app_directorio_digest') || '';
          }
        } catch {
          // Ignore storage errors
        }
        if (digest !== lastDirectorioDigestRef.current && digest !== storedDigest) {
          lastDirectorioDigestRef.current = digest;
          try {
            if (typeof sessionStorage !== 'undefined') {
              sessionStorage.setItem('app_directorio_digest', digest);
            }
          } catch {
            // Ignore storage errors
          }
          syncDirectorioOperativo(fetchedPersonas).catch(() => {});
        } else {
          lastDirectorioDigestRef.current = digest;
        }
      }

      if (!backupDiarioCheckedRef.current) {
        backupDiarioCheckedRef.current = true;
        // Asegurar copias diarias en segundo plano para ambas unidades una sola vez por sesión
        asegurarBackupDiario('GUARDIA', {
          uid: currentCuenta?.uid || 'admin',
          nombre: currentCuenta?.nombre || 'Administrador',
          rol: currentCuenta?.rol,
        }).catch(() => {});
        asegurarBackupDiario('US', {
          uid: currentCuenta?.uid || 'admin',
          nombre: currentCuenta?.nombre || 'Administrador',
          rol: currentCuenta?.rol,
        }).catch(() => {});
      }
    } catch (err) {
      console.error('Error fetching admin data:', err);
    } finally {
      setLoading(false);
    }
  };

  const verificarAvisoProgramado = async () => {
    try {
      const cfg = await getAvisoProgramadoConfig();
      const evaluacion = evaluarAvisoProgramadoPendiente({
        config: cfg,
        slotsCompletados: getSlotsCompletadosLocal(),
      });

      if (evaluacion.pendiente && evaluacion.slotKeyPendiente) {
        const slot = evaluacion.slotKeyPendiente;
        setAvisoPendiente({
          config: cfg,
          slotKey: slot,
          descripcionHorario: evaluacion.descripcionHorarioPendiente,
          esAvisoAtrasado: evaluacion.esAvisoAtrasado,
        });

        if (!slotsNotificadosRef.current.has(slot)) {
          slotsNotificadosRef.current.add(slot);
          if (!slotsPospuestosRef.current.has(slot)) {
            setMostrarModalAviso(true);
          }
          mostrarNotificacionLocalAviso({
            slotKey: slot,
            titulo: 'Recordatorio: Enviar Cuadrantes UG y US',
            mensaje: `Toca enviar los cuadrantes actualizados a ${cfg.destinatario} (${evaluacion.descripcionHorarioPendiente || cfg.horaEnvio}).`,
          });
        }
      } else {
        setAvisoPendiente(null);
      }
    } catch (err) {
      console.warn('[AdminLayout] Error comprobando aviso programado:', err);
    }
  };

  useEffect(() => {
    fetchAllData();
    verificarAvisoProgramado();

    const unsubscribeSolicitudes = subscribeSolicitudesCambio((sols) => {
      setSolicitudesCambio(sols);
    });
    const unsubscribeAusenciasUS = subscribeAusenciasUS((aus) => {
      setSolicitudesAusenciaUS(aus);
    });

    const handleAvisoUpdate = () => {
      verificarAvisoProgramado();
    };
    window.addEventListener('aviso_programado_updated', handleAvisoUpdate);
    window.addEventListener('focus', handleAvisoUpdate);

    return () => {
      unsubscribeSolicitudes();
      unsubscribeAusenciasUS();
      window.removeEventListener('aviso_programado_updated', handleAvisoUpdate);
      window.removeEventListener('focus', handleAvisoUpdate);
    };
  }, []);

  const adminInfo = {
    uid: currentCuenta?.uid || 'admin-system',
    nombre: currentCuenta?.nombre || currentCuenta?.username || 'Administrador',
    rol: currentCuenta?.rol || 'ADMIN',
  };

  // Filtrar según grupo activa
  const personasFiltradas = personas.filter(
    (p) => (p.tipoServicio || (p.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA')) === grupoActiva
  );
  const cuentasFiltradas = cuentas.filter(
    (c) => c.rol === 'ADMIN' || (c.tipoServicio || 'GUARDIA') === grupoActiva
  );

  // Actions
  const handleSavePersona = async (data: any) => {
    await crearPersona(data, adminInfo);
    await fetchAllData();
  };

  const handleUpdatePersona = async (id: string, data: Partial<Persona>) => {
    const updated = await actualizarPersona(id, data, adminInfo);
    if (selectedPersona && selectedPersona.id === id && updated) {
      setSelectedPersona(updated);
    }
    await fetchAllData();
  };

  const handleTogglePersonaActive = async (persona: Persona) => {
    await toggleEstadoPersona(persona.id, !persona.activo, adminInfo);
    if (selectedPersona && selectedPersona.id === persona.id) {
      setSelectedPersona({ ...selectedPersona, activo: !persona.activo });
    }
    await fetchAllData();
  };

  const handleDeletePersona = async (persona: Persona) => {
    await eliminarPersona(persona.id, adminInfo);
    if (selectedPersona && selectedPersona.id === persona.id) {
      setSelectedPersona(null);
    }
    await fetchAllData();
  };

  const handleCreateCuenta = async (data: {
    nombre: string;
    email: string;
    username?: string;
    password?: string;
    rol: RolUsuario;
    personaId: string | null;
    activo?: boolean;
  }) => {
    const generatedUid = `user-${Date.now()}`;
    await crearCuenta({ ...data, uid: generatedUid }, adminInfo);
    await fetchAllData();
  };

  const handleUpdateCuenta = async (
    uid: string,
    data: {
      nombre: string;
      email: string;
      username?: string;
      password?: string;
      rol: RolUsuario;
      personaId: string | null;
      activo?: boolean;
    }
  ) => {
    await modificarCuenta(uid, data, adminInfo);
    await fetchAllData();
  };

  const handleDeleteCuenta = async (cuenta: Cuenta) => {
    await eliminarCuenta(cuenta.uid, adminInfo);
    await fetchAllData();
  };

  const handleToggleCuentaActive = async (cuenta: Cuenta) => {
    await toggleEstadoCuenta(cuenta.uid, !cuenta.activo, adminInfo);
    await fetchAllData();
  };

  const handleCreateCuentaForPersona = async (persona: Persona) => {
    const { username, email } = buildUsuarioPortalCredentials(persona.nombre, persona.empleo);
    const uid = `user-${persona.id}`;
    await crearCuenta(
      {
        uid,
        personaId: persona.id,
        nombre: persona.nombre,
        username,
        email,
        rol: 'USUARIO',
        tipoServicio: persona.tipoServicio || (persona.grupo === 'US_SEGURIDAD' ? 'US' : 'GUARDIA'),
        activo: true,
      },
      adminInfo
    );
    await fetchAllData();
  };

  // Modo Administrador: Ver como usuario (vista en memoria sin suplantar Firebase Auth)
  const handleImpersonateUser = async (persona: Persona) => {
    if (!currentCuenta || currentCuenta.rol !== 'ADMIN') {
      return;
    }

    try {
      await registrarAccionAudit(
        'MODO_ADMIN_VER_COMO_USUARIO_INICIO',
        adminInfo,
        {
          tipo: 'ADMINISTRACION',
          id: persona.id,
          nombre: persona.nombre,
        },
        `Admin ${adminInfo.nombre} activó la vista previa como ${persona.nombre} (${persona.empleo} - ${persona.grupo})`
      );
      await verComoUsuario(persona);
    } catch (err) {
      console.error('Error al activar vista previa:', err);
    }
  };

  const stats: StatsPersonal = calcularStats(personasFiltradas, cuentasFiltradas);

  return (
    <div className="flex min-h-screen flex-col bg-slate-100 text-slate-900 dark:bg-slate-950 dark:text-slate-100">
      {/* Header */}
      <Header
        onToggleMobileMenu={() => setIsMobileDrawerOpen(true)}
        onNavigateTab={(tab: any, referenciaId?: any) => {
          setSelectedPersona(null);
          if (referenciaId?.startsWith('cambio-') || tab === 'cambios' || tab === 'solicitud_cambio' || tab === 'solicitudes') {
            setActiveTab('inicio');
            if (referenciaId) {
              setPendingSolicitudIdToOpen(referenciaId);
            }
          } else if (tab === 'cuadrantes') {
            setActiveTab('cuadrantes');
          } else if (tab === 'personal') {
            setActiveTab('personal');
          } else if (tab === 'inicio') {
            setActiveTab('inicio');
          } else if (tab === 'documentos') {
            setActiveTab('documentos');
          }
        }}
      />

      {/* Main Container with Sidebar + Content */}
      <div className="flex flex-1 overflow-hidden">
        {/* Sidebar for Desktop */}
        <Sidebar
          activeTab={activeTab}
          onSelectTab={(tab) => {
            setSelectedPersona(null);
            setActiveTab(tab);
          }}
          personasCount={personasFiltradas.filter((p) => p.activo).length}
        />

        {/* Dynamic Body Content */}
        <main className="flex-1 overflow-y-auto p-4 pb-24 sm:p-6 lg:p-8 md:pb-8">
          <div className="mx-auto max-w-6xl space-y-4">
            {/* SELECTOR DE GRUPO OPERATIVO (Administración) */}
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 p-3.5 bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 rounded-2xl shadow-xs">
              <div className="flex items-center gap-3">
                <div className={`p-2 rounded-xl text-white ${grupoActiva === 'GUARDIA' ? 'bg-blue-600' : 'bg-indigo-600'}`}>
                  <Shield className="w-5 h-5" />
                </div>
                <div>
                  <span className="text-[10px] font-bold text-slate-500 uppercase tracking-wider block">
                    Grupo Operativo Seleccionado
                  </span>
                  <span className="text-sm font-black text-slate-900 dark:text-white flex items-center gap-2">
                    {grupoActiva === 'GUARDIA' ? 'U.G.' : 'U.S. - GRUPO OPERATIVO'}
                    <span className="text-xs font-semibold text-slate-500 font-mono">
                      {grupoActiva === 'GUARDIA' ? '(Guardias 24h)' : '(Turnos 12h)'}
                    </span>
                  </span>
                </div>
              </div>

              <div className="flex items-center bg-slate-100 dark:bg-slate-800 p-1 rounded-xl border border-slate-200 dark:border-slate-700 self-start sm:self-auto">
                <button
                  id="btn-switch-guardia"
                  onClick={() => setGrupoActiva('GUARDIA')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                    grupoActiva === 'GUARDIA'
                      ? 'bg-blue-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Guardia (24h)
                </button>
                <button
                  id="btn-switch-us"
                  onClick={() => setGrupoActiva('US')}
                  className={`px-3.5 py-1.5 rounded-lg text-xs font-bold transition cursor-pointer ${
                    grupoActiva === 'US'
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  U.S. (Turnos 12h)
                </button>
              </div>
            </div>

            {avisoPendiente && (
              <div className="mb-4 rounded-2xl border border-amber-300 bg-amber-50 px-4 py-3 text-xs shadow-xs dark:border-amber-700/70 dark:bg-amber-950/40 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="flex items-start sm:items-center gap-2.5">
                  <BellRing className="h-4 w-4 text-amber-600 shrink-0 mt-0.5 sm:mt-0" />
                  <div className="text-amber-950 dark:text-amber-100">
                    <strong>Recordatorio programado pendiente:</strong> Enviar los cuadrantes actualizados de <strong>UG y US</strong> a <span className="font-mono">{avisoPendiente.config.destinatario}</span>
                    {avisoPendiente.descripcionHorario ? ` (${avisoPendiente.descripcionHorario})` : ''}.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => setMostrarModalAviso(true)}
                  className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-amber-600 hover:bg-amber-700 text-white px-3.5 py-2 text-[11px] font-bold shrink-0 cursor-pointer"
                >
                  <Send className="h-3.5 w-3.5" />
                  <span>Generar Excel (.xlsx) y Preparar Correo</span>
                </button>
              </div>
            )}

            {selectedPersona ? (
              <PersonaDetailPage
                persona={selectedPersona}
                cuentas={cuentasFiltradas}
                auditLogs={auditLogs}
                onBack={() => setSelectedPersona(null)}
                onUpdatePersona={handleUpdatePersona}
                onTogglePersonaActive={handleTogglePersonaActive}
                onToggleCuentaActive={handleToggleCuentaActive}
                onCreateCuentaForPersona={handleCreateCuentaForPersona}
                onImpersonate={handleImpersonateUser}
              />
            ) : (
              <>
                {activeTab === 'inicio' && (
                  <AdminDashboardPage
                    personas={personasFiltradas}
                    todasLasPersonas={personas}
                    cuentas={cuentasFiltradas}
                    tipoServicio={grupoActiva}
                    stats={stats}
                    recentLogs={auditLogs}
                    solicitudesCambioProp={solicitudesCambio}
                    solicitudesAusenciaUSProp={solicitudesAusenciaUS}
                    onSelectTab={setActiveTab}
                    onOpenNewPersonaModal={() => setIsNewPersonaModalOpen(false)}
                    adminInfo={adminInfo}
                    onRefreshPersonal={fetchAllData}
                    pendingSolicitudId={pendingSolicitudIdToOpen}
                    onClearPendingSolicitud={() => setPendingSolicitudIdToOpen(null)}
                  />
                )}

                {activeTab === 'cuadrantes' && (
                  <CuadrantesPage
                    personas={personasFiltradas}
                    tipoServicio={grupoActiva}
                    onRefreshPersonal={fetchAllData}
                  />
                )}

                {activeTab === 'patrullas' && (
                  <PatrullasModule
                    personas={personas}
                    cuenta={currentCuenta}
                  />
                )}

                {activeTab === 'documentos' && (
                  <DocumentosCambioSection isAdmin={true} />
                )}

                {activeTab === 'personal' && (
                  <PersonalPage
                    personas={personasFiltradas}
                    cuentas={cuentasFiltradas}
                    tipoServicio={grupoActiva}
                    onSavePersona={handleSavePersona}
                    onUpdatePersona={handleUpdatePersona}
                    onDeletePersona={handleDeletePersona}
                    onTogglePersonaActive={handleTogglePersonaActive}
                    onOpenDetail={(p) => setSelectedPersona(p)}
                    onImpersonatePersona={handleImpersonateUser}
                  />
                )}

                {activeTab === 'cuentas' && (
                  <CuentasPage
                    cuentas={cuentasFiltradas}
                    personas={personasFiltradas}
                    onCreateCuenta={handleCreateCuenta}
                    onUpdateCuenta={handleUpdateCuenta}
                    onDeleteCuenta={handleDeleteCuenta}
                    onToggleActive={handleToggleCuentaActive}
                    onRefreshCuentas={fetchAllData}
                  />
                )}

                {activeTab === 'historial' && <HistorialPage logs={auditLogs} />}

                {activeTab === 'backups' && (
                  <RespaldosModuleView
                    grupoActiva={grupoActiva}
                    onRestorationCompleted={fetchAllData}
                  />
                )}

                {activeTab === 'excel' && (
                  <ImportarExcelPage
                    personas={personas}
                    tipoServicio={grupoActiva}
                    onImportCompleted={fetchAllData}
                  />
                )}

                {activeTab === 'config' && (
                  <ConfiguracionPage
                    onRefreshAllData={fetchAllData}
                    onNavigateToBackups={() => setActiveTab('backups')}
                  />
                )}

                {activeTab === 'proximamente' && <ProximamentePage />}
              </>
            )}
          </div>
        </main>
      </div>

      {/* Mobile Bottom Navigation */}
      <MobileNav
        activeTab={activeTab}
        onSelectTab={(tab) => {
          setSelectedPersona(null);
          setActiveTab(tab);
        }}
      />

      {/* Mobile Drawer Navigation */}
      {isMobileDrawerOpen && (
        <div className="fixed inset-0 z-50 flex md:hidden animate-fade-in">
          {/* Backdrop */}
          <div
            className="fixed inset-0 bg-black/60 backdrop-blur-xs transition-opacity"
            onClick={() => setIsMobileDrawerOpen(false)}
          />

          {/* Drawer content */}
          <div className="relative w-72 max-w-[85vw] bg-slate-900 text-white h-full flex flex-col shadow-2xl border-r border-slate-800 z-10 overflow-y-auto">
            {/* Header */}
            <div className="flex items-center justify-between p-4 border-b border-slate-800">
              <div className="flex items-center gap-2.5">
                <div className="flex h-9 w-9 items-center justify-center rounded-xl bg-blue-600 font-bold text-white shadow-sm">
                  <Shield className="h-5 w-5" />
                </div>
                <div>
                  <h3 className="text-sm font-bold text-white leading-tight">Administración U.G.</h3>
                  <p className="text-[10px] text-slate-400">Navegación general</p>
                </div>
              </div>
              <button
                type="button"
                onClick={() => setIsMobileDrawerOpen(false)}
                className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white transition cursor-pointer"
                aria-label="Cerrar menú"
              >
                <X className="h-5 w-5" />
              </button>
            </div>

            {/* Nav list */}
            <div className="flex-1 p-3 space-y-1.5 overflow-y-auto">
              {[
                { id: 'inicio', label: 'Panel Principal', icon: LayoutDashboard, desc: 'Métricas y guardias' },
                { id: 'cuadrantes', label: 'Cuadrante Maestro', icon: CalendarDays, desc: 'Generación y 24h' },
                { id: 'patrullas', label: 'Patrullas U.G.', icon: Shield, desc: 'Capa independiente • 0h' },
                { id: 'documentos', label: 'Diligencias de Cambio', icon: FileCheck, desc: 'Documentos y diligencias' },
                { id: 'personal', label: 'Personal y Usuarios', icon: Users, desc: 'Gestión de personal' },
                { id: 'cuentas', label: 'Cuentas de Acceso', icon: KeyRound, desc: 'Roles y credenciales' },
                { id: 'historial', label: 'Trazabilidad & Auditoría', icon: History, desc: 'Registro inmutable' },
                { id: 'backups', label: 'Respaldos & Restauración', icon: Database, desc: 'Puntos de retorno' },
                { id: 'excel', label: 'Importar Personal Excel', icon: FileSpreadsheet, desc: 'Carga masiva .xlsx' },
                { id: 'config', label: 'Ajustes', icon: Settings, desc: 'Configuración general' },
              ].map((item) => {
                const Icon = item.icon;
                const isActive = activeTab === item.id;
                return (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setSelectedPersona(null);
                      setActiveTab(item.id as AdminTab);
                      setIsMobileDrawerOpen(false);
                    }}
                    className={`w-full flex items-center justify-between p-2.5 rounded-xl text-left transition cursor-pointer ${
                      isActive
                        ? 'bg-blue-600 text-white font-bold shadow-sm'
                        : 'text-slate-300 hover:bg-slate-800/80 hover:text-white'
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-lg ${
                          isActive ? 'bg-white/20 text-white' : 'bg-slate-800 text-slate-400'
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                      </div>
                      <div className="truncate">
                        <div className="text-xs font-semibold leading-tight">{item.label}</div>
                        <div className={`text-[10px] truncate ${isActive ? 'text-blue-100' : 'text-slate-400'}`}>
                          {item.desc}
                        </div>
                      </div>
                    </div>
                    <ChevronRight className={`h-4 w-4 shrink-0 ${isActive ? 'text-white' : 'text-slate-500'}`} />
                  </button>
                );
              })}
            </div>

            {/* Footer */}
            <div className="p-3 border-t border-slate-800 bg-slate-950/60 text-[10px] text-slate-400 text-center">
              Sistema de Gestión Operativa • v3.0
            </div>
          </div>
        </div>
      )}

      {/* Global New Persona Modal */}
      <PersonaFormModal
        isOpen={isNewPersonaModalOpen}
        onClose={() => setIsNewPersonaModalOpen(false)}
        onSave={handleSavePersona}
      />

      {/* Modal Global de Aviso Programado de Envío (UG + US Excel .xlsx) */}
      {avisoPendiente && (
        <AvisoProgramadoCuadrantesModal
          isOpen={mostrarModalAviso}
          onClose={() => setMostrarModalAviso(false)}
          config={avisoPendiente.config}
          slotKeyPendiente={avisoPendiente.slotKey}
          descripcionHorario={avisoPendiente.descripcionHorario}
          esAvisoAtrasado={avisoPendiente.esAvisoAtrasado}
          onCompletado={() => {
            setMostrarModalAviso(false);
            setAvisoPendiente(null);
            verificarAvisoProgramado();
          }}
          onPosponer={() => {
            slotsPospuestosRef.current.add(avisoPendiente.slotKey);
            setMostrarModalAviso(false);
          }}
        />
      )}
    </div>
  );
};
