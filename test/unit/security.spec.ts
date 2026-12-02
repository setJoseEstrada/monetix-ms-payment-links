import { generateKeyPairSync } from 'crypto';
import { sign } from 'jsonwebtoken';
import pino from 'pino';
import { Writable } from 'stream';
import { permissionsFor, ROLE_PERMISSIONS } from '../../src/shared/auth/permissions';
import { InvalidTokenError, JwtVerifier } from '../../src/shared/auth/jwt-verifier';
import { REDACT_PATHS } from '../../src/shared/http/logging.module';

const keys = () =>
  generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
const good = keys();
const attacker = keys();
const config: any = { jwt: { issuer: 'https://auth.monetix.local', audience: 'monetix-ms-payment-links' } };
const verifier = new JwtVerifier(config, { jwtPublicKey: good.publicKey, dbPassword: '', acquirerApiKey: '' });
const claims = { merchant_id: 'm-42', roles: ['colaborador'] };
const opts = { algorithm: 'RS256' as const, issuer: config.jwt.issuer, audience: config.jwt.audience, subject: 'u1', expiresIn: '5m' as const };

describe('RBAC', () => {
  it('colaborador solo consulta', () => {
    expect([...permissionsFor(['colaborador'])].sort()).toEqual(['links:read', 'payments:read']);
  });
  it('auditor es solo lectura: consulta y lee bitácora, pero no genera, no cobra ni cancela', () => {
    const p = permissionsFor(['auditor']);
    expect(p.has('links:create')).toBe(false);
    expect(p.has('audit:read')).toBe(true);
    expect(p.has('payments:create')).toBe(false);
    expect(p.has('links:cancel')).toBe(false);
    expect(p.has('payments:cancel')).toBe(false);
  });
  it('gerente genera y cancela links y cancela cobros', () => {
    const p = permissionsFor(['gerente']);
    expect(['links:create', 'links:cancel', 'payments:cancel'].every((x) => p.has(x as any))).toBe(true);
  });
  it('admin ya no existe: no da permisos', () => {
    expect(permissionsFor(['admin']).size).toBe(0);
  });
  it('un rol desconocido no da permisos', () => {
    expect(permissionsFor(['superuser']).size).toBe(0);
  });
  it('todos los roles declarados existen en la tabla', () => {
    expect(Object.keys(ROLE_PERMISSIONS).sort()).toEqual(['api_client', 'auditor', 'colaborador', 'gerente']);
  });
});

describe('JwtVerifier', () => {
  it('acepta un token RS256 válido y arma el principal', () => {
    const p = verifier.verify(sign(claims, good.privateKey, opts));
    expect(p.merchantId).toBe('m-42');
    expect(p.permissions.has('links:read')).toBe(true);
  });

  it.each([
    ['firmado con otra llave', () => sign(claims, attacker.privateKey, opts)],
    ['expirado', () => sign(claims, good.privateKey, { ...opts, expiresIn: -120 })],
    ['otra audiencia', () => sign(claims, good.privateKey, { ...opts, audience: 'otra-api' })],
    ['otro emisor', () => sign(claims, good.privateKey, { ...opts, issuer: 'https://evil' })],
    ['alg none', () => sign(claims, '', { algorithm: 'none', issuer: opts.issuer, audience: opts.audience, subject: 'u1', expiresIn: '5m' })],
    ['HS256 con la llave pública como secreto', () => {
      const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
      const body = Buffer.from(JSON.stringify({ ...claims, sub: 'u1', iss: opts.issuer, aud: opts.audience, exp: Math.floor(Date.now() / 1000) + 300 })).toString('base64url');
      const sig = require('crypto').createHmac('sha256', good.publicKey).update(`${header}.${body}`).digest('base64url');
      return `${header}.${body}.${sig}`;
    }],
    ['sin exp', () => sign(claims, good.privateKey, { algorithm: 'RS256', issuer: opts.issuer, audience: opts.audience, subject: 'u1' })],
    ['sin merchant_id', () => sign({ roles: ['gerente'] }, good.privateKey, opts)],
    ['roles que no son arreglo', () => sign({ merchant_id: 'm-42', roles: 'admin' }, good.privateKey, opts)],
  ])('rechaza un token %s', (_, make) => {
    expect(() => verifier.verify(make())).toThrow(InvalidTokenError);
  });
});

describe('Redacción de logs', () => {
  it('nunca escribe cardToken, pan, cvv ni Authorization', () => {
    let out = '';
    const sink = new Writable({ write(chunk, _e, cb) { out += chunk.toString(); cb(); } });
    const log = pino({ redact: { paths: REDACT_PATHS, censor: '[REDACTED]' } }, sink);
    log.info({ dto: { cardToken: 'tok_secret', pan: '4111111111111111', cvv: '123', amount: 100 } }, 'cobro');
    log.info({ req: { headers: { authorization: 'Bearer eyJ.abc.def' } } }, 'req');
    expect(out).not.toMatch(/tok_secret|4111111111111111|"123"|eyJ\.abc/);
    expect(out).toContain('"amount":100');
    expect(out).toContain('[REDACTED]');
  });
});
