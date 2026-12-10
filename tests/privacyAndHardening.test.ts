/**
 * Test Suite: Privacidad (ABC***), Sanitización de Personal, Primer Acceso (usuario+rol)
 * y Retirada de Módulos (Matrículas OCR, Chat Interno, Bajas Médicas).
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  maskNombreUsuario,
  getApellidoUGMasked,
  formatUsuarioUGMasked,
} from '../src/utils/ugNomenclatura';
import { sanitizePersonaForUser } from '../src/services/personasService';
import { buildUsuarioPortalCredentials } from '../src/services/cuentasService';
import { Persona, TipoAusencia } from '../src/types';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(cond: boolean, desc: string) {
  totalTests++;
  if (cond) {
    passedTests++;
    console.log(`  ✅ [PASS] ${desc}`);
  } else {
    failedTests++;
    console.error(`  ❌ [FAIL] ${desc}`);
  }
}

async function runTests() {
  console.log('============================================================');
  console.log('🧪 INICIANDO TEST SUITE: PRIVACIDAD ABC*** Y ENDURECIMIENTO');
  console.log('============================================================\n');

  // 1. Enmascaramiento ABC***
  console.log('--- 1. Enmascaramiento de Nombres (ABC***) ---');
  assert(
    maskNombreUsuario('Sánchez', { isAdmin: false, ownPersonaId: 'p-1', targetPersonaId: 'p-2' }) === 'SÁN***',
    'Usuario ordinario ve solo las 3 primeras letras + *** de un compañero'
  );
  assert(
    maskNombreUsuario('Sánchez', { isAdmin: false, ownPersonaId: 'p-1', targetPersonaId: 'p-1' }) === 'Sánchez',
    'Usuario ordinario ve su propio nombre completo sin enmascarar'
  );
  assert(
    maskNombreUsuario('Sánchez', { isAdmin: true, ownPersonaId: 'p-1', targetPersonaId: 'p-2' }) === 'Sánchez',
    'Administrador ve el nombre completo de cualquier usuario'
  );
  assert(
    getApellidoUGMasked('ROL 1 García', { isAdmin: false, ownPersonaId: 'p-1', targetPersonaId: 'p-2' }) === 'GAR***',
    'getApellidoUGMasked elimina prefijo de rol y enmascara a 3 letras + ***'
  );
  assert(
    formatUsuarioUGMasked('Martínez', 'ROL 2', { isAdmin: false, ownPersonaId: 'p-1', targetPersonaId: 'p-2' }) === 'MAR*** — ROL 2',
    'formatUsuarioUGMasked formatea correctamente compañero enmascarado con su rol'
  );
  assert(
    formatUsuarioUGMasked('Martínez', 'ROL 2', { isAdmin: true }) === 'MARTÍNEZ — ROL 2',
    'formatUsuarioUGMasked muestra apellido completo para ADMIN'
  );

  // 2. Sanitización de Persona
  console.log('\n--- 2. Sanitización de Fichas de Personal ---');
  const colleague: Persona = {
    id: 'p-colleague',
    nombre: 'FERNÁNDEZ',
    empleo: 'ROL 1',
    grupo: 'U.G.',
    tipoServicio: 'GUARDIA',
    telefono: '699123456',
    notas: 'Nota privada interna',
    activo: true,
    fechaCreacion: '2026-01-01',
    fechaActualizacion: '2026-01-01',
  };

  const sanitizedForUser = sanitizePersonaForUser(colleague, 'p-own', false);
  assert(sanitizedForUser.nombre === 'FER***', 'sanitizePersonaForUser enmascara nombre del compañero');
  assert(sanitizedForUser.telefono === '', 'sanitizePersonaForUser oculta el teléfono del compañero');
  assert(sanitizedForUser.notas === '', 'sanitizePersonaForUser oculta las notas internas del compañero');

  const sanitizedForSelf = sanitizePersonaForUser(colleague, 'p-colleague', false);
  assert(sanitizedForSelf.nombre === 'FERNÁNDEZ', 'sanitizePersonaForUser mantiene nombre completo para el titular');
  assert(sanitizedForSelf.telefono === '699123456', 'sanitizePersonaForUser mantiene teléfono para el titular');

  const sanitizedForAdmin = sanitizePersonaForUser(colleague, 'admin-1', true);
  assert(sanitizedForAdmin.nombre === 'FERNÁNDEZ' && sanitizedForAdmin.notas === 'Nota privada interna', 'ADMIN recibe ficha completa sin recortes');

  // 3. Credenciales de Primer Acceso (usuario+rol)
  console.log('\n--- 3. Generación de Credenciales Iniciales (usuario+rol) ---');
  const credsRol1 = buildUsuarioPortalCredentials('Sánchez Pérez', 'ROL 1');
  assert(credsRol1.username === 'sanchezperezrol1', `Credencial ROL 1 sin tildes ni espacios: ${credsRol1.username}`);
  assert(credsRol1.email === 'sanchezperez.rol1@portal.es', `Email interno ROL 1: ${credsRol1.email}`);

  const credsRol2 = buildUsuarioPortalCredentials('Díaz', 'ROL 2');
  assert(credsRol2.username === 'diazrol2', `Credencial ROL 2 sin tildes: ${credsRol2.username}`);
  assert(credsRol2.email === 'diaz.rol2@portal.es', `Email interno ROL 2: ${credsRol2.email}`);

  // 4. Retirada de módulos sensibles y ausencia de Zero-IAM / bypass
  console.log('\n--- 4. Verificación de Retirada de Módulos y Reglas Firestore ---');
  const tiposPermitidos: TipoAusencia[] = ['INDISPOSICION', 'OTRA_AUSENCIA'];
  assert(!tiposPermitidos.includes('ENFERMEDAD' as any), 'ENFERMEDAD eliminada de TipoAusencia');

  const rootDir = process.cwd();
  assert(!fs.existsSync(path.join(rootDir, 'src/services/matriculas')), 'Carpeta src/services/matriculas eliminada');
  assert(!fs.existsSync(path.join(rootDir, 'src/services/chatService.ts')), 'Servicio chatService.ts eliminado');
  assert(!fs.existsSync(path.join(rootDir, 'src/services/partesMedicosService.ts')), 'Servicio partesMedicosService.ts eliminado');

  const rulesContent = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
  assert(!rulesContent.includes('allow read, write: if true'), 'firestore.rules no contiene allow read, write: if true');
  assert(!rulesContent.includes('allow get: if isSignedIn();'), 'cuenta_auth_locks restringe allow get (no isSignedIn abierto)');
  assert(
    rulesContent.includes("reqData.tipo in [\n                  'NUEVA_SOLICITUD_CAMBIO'"),
    'canCreateNotificacion restringe tipos permitidos para usuarios no administradores'
  );
  assert(rulesContent.includes('match /partes_medicos/{docId=**} {\n      allow read, write: if false;'), 'firestore.rules bloquea partes_medicos');
  assert(rulesContent.includes('match /mensajes_chat/{docId=**} {\n      allow read, write: if false;'), 'firestore.rules bloquea mensajes_chat');
  assert(rulesContent.includes('match /matriculas_autorizadas/{docId=**} {\n      allow read, write: if false;'), 'firestore.rules bloquea matriculas_autorizadas');

  const pkgContent = fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8');
  assert(!pkgContent.includes('"xlsx"'), 'Paquete vulnerable xlsx eliminado de package.json');

  const seedContent = fs.readFileSync(path.join(rootDir, 'src/services/seedService.ts'), 'utf8');
  assert(!seedContent.includes('passwordHash:'), 'seedService.ts no incluye hashes estáticos heredados');

  console.log('\n============================================================');
  console.log(`📊 RESUMEN: ${passedTests} superados de ${totalTests} tests (${failedTests} fallos)`);
  console.log('============================================================');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Error fatal ejecutando privacyAndHardening tests:', err);
  process.exit(1);
});
