/**
 * Genera el par RSA local para JWT. La llave privada simula al proveedor de identidad
 * (Cognito/Auth0); el servicio solo carga la pública. Ambas están en .gitignore.
 */
import { generateKeyPairSync } from 'crypto';
import { mkdirSync, writeFileSync } from 'fs';

const { publicKey, privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
mkdirSync('keys', { recursive: true });
writeFileSync('keys/jwt-private.pem', privateKey, { mode: 0o600 });
writeFileSync('keys/jwt-public.pem', publicKey);
console.log('Llaves creadas en ./keys (no se suben al repo)');
