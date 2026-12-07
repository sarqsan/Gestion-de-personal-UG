import { Persona, Empleo } from '../types';

/**
 * Convierte el rol interno ('ROL 1' | 'ROL 2') a la nomenclatura visible de la U.G. ('ROL 1' | 'ROL 2').
 */
export const getRolUG = (empleo?: Empleo | string | null): 'ROL 1' | 'ROL 2' => {
  if (!empleo) return 'ROL 2';
  const emp = empleo.toString().toUpperCase();
  if (emp === 'ROL 1' || emp === 'ROL1' || emp.includes('ROL 1')) return 'ROL 1';
  return 'ROL 2';
};

/**
 * Nombres y apellidos estandarizados para la U.G.
 */
const DEFAULT_APELLIDOS_ROL1 = [
  'GARCÍA', 'LÓPEZ', 'MARTÍNEZ', 'SÁNCHEZ', 'FERNÁNDEZ',
  'ROMERO', 'TORRES', 'NAVARRO', 'DELGADO', 'CASTRO', 'ORTIZ'
];

const DEFAULT_APELLIDOS_ROL2 = [
  'RUIZ', 'HERNÁNDEZ', 'SERRANO', 'MOLINA', 'BLANCO',
  'MORALES', 'SUÁREZ', 'ORTEGA', 'MARÍN', 'SOTO', 'VEGA'
];

export type PersonaLike = Persona | { nombre?: string; empleo?: Empleo | string; [key: string]: any };

/**
 * Obtiene el apellido operativo del usuario para la U.G., eliminando cualquier prefijo de rol.
 */
export const getApellidoUG = (personaOrNombre?: PersonaLike | string | null): string => {
  if (!personaOrNombre) return 'USUARIO';
  let raw = '';
  let empHint: string | undefined;

  if (typeof personaOrNombre === 'string') {
    raw = personaOrNombre;
  } else if (typeof personaOrNombre === 'object' && personaOrNombre !== null) {
    raw = typeof personaOrNombre.nombre === 'string' ? personaOrNombre.nombre : '';
    empHint = typeof personaOrNombre.empleo === 'string' ? personaOrNombre.empleo : undefined;
  }

  raw = (raw || '').trim();

  if (raw.includes('—') || raw.includes(' - ')) {
    raw = raw.split(/[—\-]/)[0].trim();
  }

  // Eliminar prefijos de rol (ROL 1, ROL 2, etc.)
  let clean = raw
    .replace(/^(rol\s*1\s*u\.s\.|rol\s*2\s*u\.s\.|rol\s*1|rol\s*2|r1|r2)\s+/i, '')
    .trim();

  // Si solo era "1", "2", "ROL 1 1" o quedó vacío tras limpiar el prefijo
  const numMatch = clean.match(/^\d+$/);
  if (numMatch || !clean) {
    const idx = numMatch ? (parseInt(numMatch[0], 10) - 1) : 0;
    const isRol1 = empHint ? empHint.toString().toUpperCase().includes('1') : false;
    if (isRol1) {
      return DEFAULT_APELLIDOS_ROL1[Math.abs(idx) % DEFAULT_APELLIDOS_ROL1.length];
    } else {
      return DEFAULT_APELLIDOS_ROL2[Math.abs(idx) % DEFAULT_APELLIDOS_ROL2.length];
    }
  }

  return clean.toUpperCase();
};

/**
 * Formatea la identificación reglamentaria de un usuario de la U.G.:
 * APELLIDO — ROL 1 / ROL 2 (Ejemplo: "ARQUERO — ROL 1")
 */
export const formatUsuarioUG = (
  personaOrNombre?: PersonaLike | string | null,
  empleo?: Empleo | string | null
): string => {
  if (!personaOrNombre) {
    const rol = getRolUG(empleo);
    return `USUARIO — ${rol}`;
  }
  
  if (typeof personaOrNombre === 'object' && personaOrNombre !== null) {
    const apellido = getApellidoUG(personaOrNombre);
    const rol = getRolUG(personaOrNombre.empleo || empleo);
    return `${apellido} — ${rol}`;
  }

  const apellido = getApellidoUG(personaOrNombre);
  const rol = getRolUG(empleo);
  return `${apellido} — ${rol}`;
};

/**
 * Denominación del grupo
 */
export const NOMBRE_GRUPO_UG = 'U.G.';

/**
 * Denominación neutra de imaginaria
 */
export const formatImaginariaUG = (): string => {
  return 'IMAGINARIA';
};

export interface MaskNombreOptions {
  isAdmin?: boolean;
  ownPersonaId?: string | null;
  ownNombre?: string | null;
  targetPersonaId?: string | null;
}

/**
 * Enmascara un nombre para usuarios ordinarios mostrando solo las 3 primeras letras
 * seguidas de '***'. Administradores y el propio titular ven el nombre completo.
 */
export const maskNombreUsuario = (
  nombreRaw?: string | null,
  options?: MaskNombreOptions
): string => {
  const clean = (nombreRaw || '').toString().trim();
  if (!clean) return 'USU***';

  if (options?.isAdmin) {
    return clean;
  }

  if (options?.ownPersonaId && options?.targetPersonaId) {
    if (options.ownPersonaId === options.targetPersonaId) {
      return clean;
    }
  } else if (options?.ownNombre) {
    const cleanOwn = getApellidoUG(options.ownNombre).toUpperCase();
    const cleanTarget = getApellidoUG(clean).toUpperCase();
    if (cleanOwn && cleanTarget === cleanOwn) {
      return clean;
    }
  }

  const apellido = getApellidoUG(clean);
  if (/\*\*\*$/.test(apellido)) {
    return apellido;
  }
  const visible = apellido.slice(0, 3);
  return `${visible}***`;
};

export const getApellidoUGMasked = (
  personaOrNombre?: PersonaLike | string | null,
  options?: MaskNombreOptions
): string => {
  const apellido = getApellidoUG(personaOrNombre);
  const targetId =
    options?.targetPersonaId ??
    (typeof personaOrNombre === 'object' && personaOrNombre !== null ? personaOrNombre.id : undefined);

  if (options?.isAdmin) {
    return apellido;
  }
  if (options?.ownPersonaId && targetId && options.ownPersonaId === targetId) {
    return apellido;
  }
  if (!targetId && options?.ownNombre) {
    const cleanOwn = getApellidoUG(options.ownNombre).toUpperCase();
    if (cleanOwn && apellido === cleanOwn) {
      return apellido;
    }
  }
  if (/\*\*\*$/.test(apellido)) {
    return apellido;
  }
  return `${apellido.slice(0, 3)}***`;
};

export const formatUsuarioUGMasked = (
  personaOrNombre?: PersonaLike | string | null,
  empleo?: Empleo | string | null,
  options?: MaskNombreOptions
): string => {
  const rol =
    typeof personaOrNombre === 'object' && personaOrNombre !== null
      ? getRolUG(personaOrNombre.empleo || empleo)
      : getRolUG(empleo);
  if (!personaOrNombre) {
    return `${options?.isAdmin ? 'USUARIO' : 'USU***'} — ${rol}`;
  }
  const apellido = getApellidoUGMasked(personaOrNombre, options);
  return `${apellido} — ${rol}`;
};

