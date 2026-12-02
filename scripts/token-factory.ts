import { readFileSync } from 'fs';
import { sign, SignOptions } from 'jsonwebtoken';

export interface TokenInput {
  merchantId: string;
  roles: string[];
  subject?: string;
  expiresIn?: SignOptions['expiresIn'];
  privateKey?: string;
  issuer?: string;
  audience?: string;
}

/** Emite un JWT como lo haría el IdP. Solo para desarrollo y pruebas. */
export function mintToken(t: TokenInput): string {
  const key = t.privateKey ?? readFileSync('keys/jwt-private.pem', 'utf8');
  return sign({ merchant_id: t.merchantId, roles: t.roles }, key, {
    algorithm: 'RS256',
    subject: t.subject ?? `${t.roles[0]}@${t.merchantId}`, // = app_user.user_id sembrado
    issuer: t.issuer ?? process.env.JWT_ISSUER ?? 'https://auth.monetix.local',
    audience: t.audience ?? process.env.JWT_AUDIENCE ?? 'monetix-ms-payment-links',
    expiresIn: t.expiresIn ?? '15m',
  });
}
