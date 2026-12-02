import { Permission } from './permissions';

/** Quién llama. Se arma SOLO a partir del JWT validado; nunca del body. */
export interface Principal {
  subject: string;
  merchantId: string;
  roles: string[];
  permissions: ReadonlySet<Permission>;
}

/** Contexto de cada petición que los casos de uso necesitan para auditar. */
export interface RequestContext {
  principal: Principal;
  requestId: string;
  /** W3C traceparent de esta petición. Se propaga a los eventos de Kafka. */
  traceparent?: string;
}
