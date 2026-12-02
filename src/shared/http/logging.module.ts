import { randomUUID } from 'crypto';
import { LoggerModule } from 'nestjs-pino';

/**
 * Logs JSON estructurados. `redact` reemplaza los campos sensibles por "[REDACTED]" ANTES
 * de escribir: aunque alguien loguee un objeto completo por error, el dato no sale.
 */
export const REDACT_PATHS = [
  'req.headers.authorization',
  'req.headers.cookie',
  'req.headers["x-api-key"]',
  'req.body.cardToken',
  '*.cardToken',
  '*.pan',
  '*.cvv',
  '*.password',
  '*.dbPassword',
  '*.acquirerApiKey',
  // PII del pagador
  '*.email',
  '*.telephone',
  '*.recipient',
];

export const AppLoggerModule = LoggerModule.forRoot({
  pinoHttp: {
    level: process.env.LOG_LEVEL ?? (process.env.NODE_ENV === 'test' ? 'silent' : 'info'),
    redact: { paths: REDACT_PATHS, censor: '[REDACTED]' },
    genReqId: (req, res) => {
      const incoming = req.headers['x-request-id'];
      const id = typeof incoming === 'string' && /^[A-Za-z0-9-]{8,64}$/.test(incoming) ? incoming : randomUUID();
      res.setHeader('X-Request-Id', id);
      return id;
    },
    customProps: (req) => ({ merchantId: (req as { principal?: { merchantId: string } }).principal?.merchantId }),
    serializers: {
      req: (req) => ({ id: req.id, method: req.method, url: req.url }),
    },
  },
});
