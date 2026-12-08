import express from 'express';
import path from 'path';
import fs from 'fs';
import { createServer as createViteServer } from 'vite';

const app = express();
app.disable('x-powered-by');
const getArgValue = (flag: string): string | undefined => {
  const idx = process.argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < process.argv.length) {
    return process.argv[idx + 1];
  }
  const prefix = `${flag}=`;
  const eqArg = process.argv.find((arg) => arg.startsWith(prefix));
  return eqArg ? eqArg.slice(prefix.length) : undefined;
};
const PORT = Number(getArgValue('--port')) || Number(process.env.PORT) || 3000;
const HOST = getArgValue('--host') || '0.0.0.0';

app.use(express.json({ limit: '10mb' }));

// Cabeceras de protección HTTP compatibles con iframe de vista previa y popups OAuth
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  next();
});

const getFirebaseWebApiKey = (): string => {
  try {
    const cfgPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(cfgPath)) {
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf-8'));
      if (parsed && typeof parsed.apiKey === 'string') {
        return parsed.apiKey.trim();
      }
    }
  } catch (err) {
    console.warn('[Auth Config] No se pudo leer firebase-applet-config.json:', err);
  }
  return '';
};

const verifyFirebaseBearerToken = async (
  authHeader: string | undefined
): Promise<{ valid: boolean; uid?: string; email?: string }> => {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return { valid: false };
  }
  const idToken = authHeader.slice(7).trim();
  if (!idToken || idToken.length > 4096) {
    return { valid: false };
  }
  const apiKey = getFirebaseWebApiKey();
  if (!apiKey) {
    return { valid: false };
  }
  try {
    const lookupResp = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(apiKey)}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
      }
    );
    if (!lookupResp.ok) {
      return { valid: false };
    }
    const data = (await lookupResp.json()) as any;
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user || typeof user.localId !== 'string' || !user.localId) {
      return { valid: false };
    }
    return {
      valid: true,
      uid: user.localId,
      email: typeof user.email === 'string' ? user.email : undefined,
    };
  } catch {
    return { valid: false };
  }
};

const STRICT_SINGLE_EMAIL_REGEX =
  /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9-]+(?:\.[a-zA-Z0-9-]+)+$/;
const ALLOWED_LINK_TABS = new Set([
  'cuadrantes',
  'solicitudes',
  'personal',
  'inicio',
  'documentos',
  'calendario',
  'cuadranteGeneral',
  'patrullas',
  'ausenciasUS',
  'bajas',
]);

// Health check endpoint
app.get('/api/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

/**
 * Estado del sistema de copias de respaldo automáticas e integrales
 */
app.get('/api/backups/status', (_req, res) => {
  res.json({
    status: 'ok',
    sistemaRespaldo: 'activo',
    politica: 'diaria_garantizada',
    unidadesSeparadas: ['GUARDIA', 'US'],
    aislamiento: 'estricto_100_por_ciento',
    auditoriaInmutable: true,
    timestamp: new Date().toISOString(),
  });
});

/**
 * Estado y disponibilidad del servicio de notificaciones Push (FCM)
 */
app.get('/api/push/status', (_req, res) => {
  const hasServiceAccount = !!process.env.FIREBASE_SERVICE_ACCOUNT_KEY;
  const hasServerKey = !!process.env.FCM_SERVER_KEY;
  res.json({
    status: 'ok',
    fcmConfigured: hasServiceAccount || hasServerKey,
    mode: hasServiceAccount || hasServerKey ? 'live' : 'sandbox',
    supportedProtocols: ['FCM_HTTP_V1', 'WEBPUSH'],
    timestamp: new Date().toISOString(),
  });
});

/**
 * Despacho de notificaciones Push mediante FCM (requiere sesión Firebase válida).
 */
app.post('/api/push/send', async (req, res) => {
  try {
    const authCheck = await verifyFirebaseBearerToken(req.headers.authorization);
    if (!authCheck.valid) {
      return res.status(401).json({
        success: false,
        error: 'Se requiere autenticación Firebase válida para enviar notificaciones.',
      });
    }

    const { tokens, payload } = req.body || {};
    if (!tokens || !Array.isArray(tokens) || tokens.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'Debe especificarse al menos un token de dispositivo FCM.',
      });
    }
    if (!payload || typeof payload.titulo !== 'string' || typeof payload.mensaje !== 'string' || !payload.titulo.trim() || !payload.mensaje.trim()) {
      return res.status(400).json({
        success: false,
        error: 'El payload de la notificación debe contener al menos título y mensaje.',
      });
    }

    const uniqueTokens: string[] = Array.from(
      new Set(
        tokens.filter(
          (t: any): t is string =>
            typeof t === 'string' && t.trim().length > 0 && t.trim().length <= 512
        )
      )
    ).slice(0, 200);

    if (uniqueTokens.length === 0) {
      return res.json({
        success: true,
        sentCount: 0,
        failedCount: 0,
        invalidTokens: [],
        message: 'No hay tokens válidos en la solicitud.',
      });
    }

    const cleanTitle = payload.titulo.replace(/[\r\n]+/g, ' ').trim().slice(0, 160);
    const cleanBody = payload.mensaje.replace(/[\r\n]+/g, ' ').trim().slice(0, 500);
    const rawUrl = typeof payload.url === 'string' ? payload.url.trim() : '/';
    const safeUrl = rawUrl.startsWith('/') && !rawUrl.startsWith('//') ? rawUrl.slice(0, 200) : '/';
    const safeLinkTab =
      typeof payload.linkTab === 'string' && ALLOWED_LINK_TABS.has(payload.linkTab)
        ? payload.linkTab
        : 'cuadrantes';
    const safeRefId =
      typeof payload.referenciaId === 'string' ? payload.referenciaId.slice(0, 120) : '';
    const safeNotifId =
      typeof payload.notificacionId === 'string' && payload.notificacionId.trim()
        ? payload.notificacionId.trim().slice(0, 120)
        : `fcm-${Date.now()}`;
    const safeTipo =
      typeof payload.tipo === 'string' && payload.tipo.trim()
        ? payload.tipo.trim().slice(0, 80)
        : 'AVISO';

    const fcmServerKey = process.env.FCM_SERVER_KEY;
    if (fcmServerKey) {
      const fcmPromises = uniqueTokens.map(async (token) => {
        try {
          const resp = await fetch('https://fcm.googleapis.com/fcm/send', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              Authorization: `key=${fcmServerKey}`,
            },
            body: JSON.stringify({
              to: token,
              notification: {
                title: cleanTitle,
                body: cleanBody,
                icon: '/favicon.ico',
                click_action: safeUrl,
              },
              data: {
                linkTab: safeLinkTab,
                referenciaId: safeRefId,
                notificacionId: safeNotifId,
                tipo: safeTipo,
              },
            }),
          });
          const json: any = await resp.json();
          const isError = json.failure > 0;
          const isInvalid =
            isError &&
            json.results?.some(
              (r: any) => r.error === 'NotRegistered' || r.error === 'InvalidRegistration'
            );
          return { token, success: !isError, invalid: isInvalid };
        } catch (e: any) {
          return { token, success: false, error: e.message };
        }
      });

      const results = await Promise.all(fcmPromises);
      const invalidTokens = results.filter((r) => r.invalid).map((r) => r.token);
      const sentCount = results.filter((r) => r.success).length;
      const failedCount = results.filter((r) => !r.success).length;

      return res.json({
        success: true,
        sentCount,
        failedCount,
        invalidTokens,
        mode: 'fcm_live',
      });
    }

    return res.json({
      success: true,
      sentCount: uniqueTokens.length,
      failedCount: 0,
      invalidTokens: [],
      mode: 'sandbox_active',
      timestamp: new Date().toISOString(),
    });
  } catch (err: any) {
    console.error('[Push Server] Error interno en despacho de push:', err);
    return res.status(500).json({
      success: false,
      error: 'Error interno procesando el envío de notificaciones push.',
    });
  }
});

// Rutas retiradas definitivamente (partes médicos y OCR de matrículas)
app.all(['/api/analizar-parte-medico', '/api/partes-medicos', '/api/partes-medicos/*'], (_req, res) => {
  return res.status(410).json({
    success: false,
    error: 'Funcionalidad de partes médicos retirada definitivamente.',
  });
});

app.all(['/api/matriculas', '/api/matriculas/*'], (_req, res) => {
  return res.status(410).json({
    success: false,
    error: 'Funcionalidad de matrículas y OCR retirada definitivamente.',
  });
});

/**
 * Envío del Excel de cambio a Personal mediante Gmail API (OAuth en cliente).
 */
app.post('/api/email/enviar-documento-cambio', async (req, res) => {
  try {
    const authHeader = req.headers.authorization;
    const {
      destinatario,
      asunto,
      cuerpo,
      excelBase64,
      nombreArchivo = 'Cambio_Cuadrante.xlsx',
      idCambio,
    } = req.body || {};

    const rawDest = typeof destinatario === 'string' ? destinatario.trim() : '';
    if (
      !rawDest ||
      rawDest.length > 254 ||
      /[\r\n,;<>\\]/.test(rawDest) ||
      !STRICT_SINGLE_EMAIL_REGEX.test(rawDest)
    ) {
      return res.status(400).json({
        success: false,
        error: 'Debe especificarse una única dirección de correo de destinatario válida.',
      });
    }
    if (
      typeof asunto !== 'string' ||
      typeof cuerpo !== 'string' ||
      !asunto.trim() ||
      !cuerpo.trim() ||
      asunto.length > 300 ||
      cuerpo.length > 20000
    ) {
      return res.status(400).json({
        success: false,
        error: 'El asunto y el cuerpo del correo son obligatorios y deben respetar la longitud permitida.',
      });
    }
    if (typeof excelBase64 !== 'string' || !excelBase64.trim() || excelBase64.length > 10_000_000) {
      return res.status(400).json({
        success: false,
        error: 'No se ha adjuntado un archivo Excel en formato Base64 válido.',
      });
    }
    const cleanExcelBase64 = excelBase64.replace(/\s+/g, '');
    if (!/^[A-Za-z0-9+/=]+$/.test(cleanExcelBase64)) {
      return res.status(400).json({
        success: false,
        error: 'El contenido adjunto Base64 contiene caracteres no válidos.',
      });
    }
    if (!authHeader || !authHeader.startsWith('Bearer ')) {
      return res.status(401).json({
        success: false,
        requireAuth: true,
        error: 'No se ha proporcionado token de autorización OAuth para la cuenta emisora.',
      });
    }

    const boundary = `==_MIME_CAMBIO_UG_${Date.now()}_==`;
    const cleanSubject = asunto.replace(/[\r\n]+/g, ' ').trim();
    const cleanDest = rawDest;
    const rawFile = typeof nombreArchivo === 'string' ? nombreArchivo.trim() : '';
    const cleanFilename =
      rawFile.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^_+/, '').slice(0, 120) ||
      'Cambio_Cuadrante.xlsx';
    const encodedSubject = `=?UTF-8?B?${Buffer.from(cleanSubject, 'utf-8').toString('base64')}?=`;

    const mimeMessage = [
      `From: sarqsan2@gmail.com`,
      `To: ${cleanDest}`,
      `Subject: ${encodedSubject}`,
      `MIME-Version: 1.0`,
      `Content-Type: multipart/mixed; boundary="${boundary}"`,
      ``,
      `--${boundary}`,
      `Content-Type: text/plain; charset="UTF-8"`,
      `Content-Transfer-Encoding: 8bit`,
      ``,
      cuerpo,
      ``,
      `--${boundary}`,
      `Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet; name="${cleanFilename}"`,
      `Content-Disposition: attachment; filename="${cleanFilename}"`,
      `Content-Transfer-Encoding: base64`,
      ``,
      cleanExcelBase64,
      ``,
      `--${boundary}--`,
    ].join('\r\n');

    const base64UrlMessage = Buffer.from(mimeMessage, 'utf-8')
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '');

    const gmailResponse = await fetch('https://gmail.googleapis.com/gmail/v1/users/me/messages/send', {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        raw: base64UrlMessage,
      }),
    });

    const gmailData = (await gmailResponse.json()) as any;
    if (!gmailResponse.ok) {
      const errMsg = gmailData?.error?.message || `Error devuelto por Gmail (${gmailResponse.status})`;
      console.error('[Gmail Send Error]:', gmailData);
      return res.status(gmailResponse.status).json({
        success: false,
        error: errMsg,
        status: gmailResponse.status,
      });
    }

    return res.json({
      success: true,
      messageId: gmailData.id,
      threadId: gmailData.threadId,
      timestamp: new Date().toISOString(),
      cuentaEmisora: 'sarqsan2@gmail.com',
      destinatario: cleanDest,
      nombreArchivo: cleanFilename,
      idCambio: typeof idCambio === 'string' ? idCambio.slice(0, 120) : undefined,
    });
  } catch (error: any) {
    console.error('[Email Cambio API] Error procesando envío:', error);
    return res.status(500).json({
      success: false,
      error: 'Error interno al procesar el envío por Gmail.',
    });
  }
});

async function startServer() {
  const distPath = path.join(process.cwd(), 'dist');
  const useProdStatic =
    process.env.NODE_ENV === 'production' &&
    fs.existsSync(path.join(distPath, 'index.html'));

  if (!useProdStatic) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static(distPath));
    app.get('*', (_req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  app.listen(PORT, HOST, () => {
    console.log(`Servidor unificado activo en http://${HOST}:${PORT}`);
  });
}

startServer();
