/**
 * RBAC en un solo lugar. Los endpoints piden PERMISOS, no roles:
 * cambiar qué puede hacer un rol es editar esta tabla, sin tocar controladores.
 */
export const PERMISSIONS = [
  'links:read',
  'links:create',
  'links:cancel',
  'payments:read',
  'payments:create',
  'payments:cancel',
  'balance:read',
  'audit:read',
] as const;
export type Permission = (typeof PERMISSIONS)[number];

export const ROLE_PERMISSIONS: Readonly<Record<string, readonly Permission[]>> = {
  /** Colaborador: solo consulta links y cobros de su comercio. */
  colaborador: ['links:read', 'payments:read'],
  /**
   * Auditor: SOLO LECTURA. Consulta links, cobros, saldo y la bitácora.
   * Segregación de funciones: quien audita no opera.
   */
  auditor: ['links:read', 'payments:read', 'balance:read', 'audit:read'],
  /** Gerente del comercio: genera y cancela links, cancela cobros y ve todo. */
  gerente: [...PERMISSIONS],
  /** Credencial máquina-a-máquina del backend del comercio (OAuth2 client credentials). */
  api_client: ['payments:create', 'payments:read', 'links:read'],
};

export function permissionsFor(roles: readonly string[]): Set<Permission> {
  const result = new Set<Permission>();
  for (const role of roles) {
    for (const p of ROLE_PERMISSIONS[role] ?? []) result.add(p); // rol desconocido = sin permisos
  }
  return result;
}
