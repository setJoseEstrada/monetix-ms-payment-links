# API · monetix-ms-payment-links

> **Contrato oficial:** [`openapi.yaml`](openapi.yaml) (OpenAPI 3.1). Esta guía lo explica con ejemplos; si difieren, manda el OpenAPI. La prueba `test/unit/openapi.spec.ts` falla si el código expone una ruta que no está documentada.

Referencia de la API para quien la consume: cómo autenticarse, qué recibe y qué responde cada endpoint, códigos de error, tipos de dato, roles y límites. Al final, cómo usar la colección de Postman.

> Todas las respuestas de ejemplo son reales, tomadas del servicio corriendo en local.

---

## 1. Antes de empezar: autenticación (el "login")

La API **no tiene endpoint de login** a propósito. Quien autentica es un **proveedor de identidad** (IdP: Cognito, Auth0, Entra ID…). El IdP emite un **JWT firmado con RS256** y la API solo lo **verifica** con la llave pública. Así la API nunca guarda contraseñas y no puede emitir tokens.

```
1. Usuario/backend --login--> IdP --> JWT (firmado con la llave PRIVADA del IdP)
2. Cliente --Authorization: Bearer <JWT>--> API (verifica con la llave PÚBLICA)
```

### En local, el "login" es generar el token

No hay IdP (proveedor de identidad: Cognito, Auth0, Okta…) en local. Lo simulamos con un par de llaves RSA en `keys/`: la **privada** firma los tokens (papel del IdP) y la **pública** la usa la API para validarlos (RS256).

```bash
cd monetix-ms-payment-links
npm run keys:generate                                       # 1.ª vez: crea keys/jwt-private.pem y keys/jwt-public.pem (con Docker --profile app ya existen)
npm run postman:env                                         # todos los roles -> environment de Postman
npm run -s token -- --merchant m-42 --roles gerente --ttl 8h  # uno solo, para copiar y pegar
```

### Qué lleva el token

| Claim | Ejemplo | Para qué |
|---|---|---|
| `sub` | `gerente@m-42` | Quién es. Queda en la bitácora |
| `merchant_id` | `m-42` | **De qué comercio es.** Toda consulta se filtra por este valor |
| `roles` | `["gerente"]` | Qué puede hacer |
| `iss` / `aud` | `https://auth.monetix.local` / `monetix-ms-payment-links` | Que lo emitió nuestro IdP y para esta API |
| `exp` | 15 min por defecto | Vencimiento |

La API rechaza con **401** un token sin firma (`alg: none`), firmado con otro algoritmo o llave, vencido, o con otro `iss`/`aud`.

### Cómo se envía

```
Authorization: Bearer eyJhbGciOiJSUzI1NiIs...
```

---

## 2. Roles y qué puede hacer cada uno

| Permiso | colaborador | auditor | gerente | api_client |
|---|:-:|:-:|:-:|:-:|
| `links:read` ver links e historial | Sí | Sí | Sí | Sí |
| `links:create` generar links | | | Sí | |
| `links:cancel` cancelar links | | | Sí | |
| `payments:read` ver cobros | Sí | Sí | Sí | Sí |
| `payments:create` cobrar | | | Sí | Sí |
| `payments:cancel` cancelar cobros | | | Sí | |
| `balance:read` ver saldo | | Sí | Sí | |
| `audit:read` ver bitácora | | Sí | Sí | |

| Rol | Quién es | Limitaciones |
|---|---|---|
| `colaborador` | Empleado del comercio | Solo consulta links y cobros. No ve saldo ni bitácora |
| `auditor` | Revisión interna o externa | Solo lectura de todo. **No genera, no cobra, no cancela** (segregación de funciones) |
| `gerente` | Responsable del comercio | Todo, solo dentro de su comercio |
| `api_client` | El backend del comercio (máquina a máquina) | Cobrar y consultar. No cancela ni genera links |

**Regla para todos:** un usuario **solo ve y toca su propio comercio** (`merchant_id` del token). Un id de otro comercio responde **404**, como si no existiera.

---

## 3. Convenciones

| Tema | Regla |
|---|---|
| Base URL local | API `http://localhost:3100` · worker de settlement `http://localhost:3101` (otro repositorio) |
| Formato | JSON, `Content-Type: application/json`, máximo **10 KB** por petición |
| Nombres | `camelCase` en JSON |
| Dinero | **Entero en centavos**: `15000` = $150.00. Nunca decimales |
| Monedas | `MXN`, `USD` (ISO 4217) |
| Fechas | ISO 8601 en UTC: `2026-12-01T23:54:25.161Z` |
| Ids | UUID v4. Un id mal formado -> 400 |
| Campos extra | Cualquier campo no documentado -> **400** (así la API no puede recibir datos de tarjeta por error) |
| Rate limit | 120 peticiones por minuto por comercio. Headers `X-RateLimit-Limit`, `X-RateLimit-Remaining` y, al rebasarlo, `Retry-After` |
| Correlación | Cada respuesta trae `X-Request-Id`; si mandas uno, se respeta. Dalo al reportar un problema |

### Formato de error (igual en todos los endpoints)

```json
{ "error": "FORBIDDEN", "message": "Permiso requerido: links:create", "requestId": "e17946d9-6e40-4f7f-aff7-fb3f1982f5bc" }
```

En errores de validación, `message` es una lista con cada campo que falló:

```json
{ "error": "BAD_REQUEST",
  "message": ["property pan should not exist", "amount must be an integer number",
              "currency must be one of the following values: MXN, USD"],
  "requestId": "daa54b13-..." }
```

---

## 4. Endpoints

### 4.1 `GET /health` · salud

| | |
|---|---|
| Auth | Ninguna |
| Respuesta | `200 {"status":"ok"}` |
| Uso | Probes de Kubernetes y balanceador |

---

### 4.2 `POST /v1/payment-links` · generar un link de pago

| | |
|---|---|
| Permiso | `links:create` -> **gerente** |
| Éxito | **201** con el link en estado `ACTIVE` |

**Cuerpo:**

| Campo | Tipo | Obligatorio | Regla |
|---|---|:-:|---|
| `amount` | entero | Sí | Centavos, de 1 a 1 000 000 000 |
| `currency` | string | Sí | `MXN` o `USD` |
| `description` | string | Sí | 1 a 140 caracteres |
| `expiresInMinutes` | entero | Sí | 5 a 43 200 (30 días) |
| `additionalInfo` | objeto | | Datos libres del comercio (número de pedido…). Sin datos de tarjeta |
| `customer.email` | string | | Email válido, máx. 254 |
| `customer.telephone` | string | | E.164: `+525512345678` |
| `dispatch.channel` | string | | `SMS`, `EMAIL` o `WHATSAPP` |
| `dispatch.recipient` | string | con `dispatch` | 3 a 254 caracteres |

```json
{
  "amount": 15000, "currency": "MXN", "description": "Pedido 1001 · 2 pizzas", "expiresInMinutes": 60,
  "additionalInfo": { "orderId": "1001" },
  "customer": { "email": "cliente@example.com", "telephone": "+525512345678" },
  "dispatch": { "channel": "EMAIL", "recipient": "cliente@example.com" }
}
```

**Respuesta 201:**

```json
{
  "id": "116c3e15-e285-4301-a736-c2854072809d",
  "merchantId": "m-42",
  "url": "http://localhost:3100/l/lgJ4AUvPPkBXKXGSWbpCbSDIBpI6H7Vt",
  "amount": 15000, "currency": "MXN", "description": "demo",
  "status": "ACTIVE",
  "expiresAt": "2026-12-02T00:54:25.161Z",
  "paidPaymentId": null,
  "additionalInfo": {},
  "createdBy": "gerente@m-42",
  "createdAt": "2026-12-01T23:54:25.161Z"
}
```

| Campo | Significado |
|---|---|
| `url` | Lo que se envía al cliente. Contiene un token aleatorio de 192 bits, no el id |
| `status` | `ACTIVE`, `PAID`, `EXPIRED` o `CANCELLED` |
| `paidPaymentId` | El cobro que lo pagó, cuando está `PAID` |

**Errores:** 400 validación · 401 · 403 rol sin permiso o comercio suspendido · 413 cuerpo > 10 KB · 429.

---

### 4.3 `GET /v1/payment-links` · listar links

| | |
|---|---|
| Permiso | `links:read` -> todos los roles |
| Query | `limit` entero 1–100 (default 20) · `status` opcional `ACTIVE`/`PAID`/`EXPIRED`/`CANCELLED` |
| Respuesta | `200 { "items": [ <link>, ... ] }`, más recientes primero |
| Errores | 400 query inválido · 401 · 429 |

### 4.4 `GET /v1/payment-links/:id` · ver un link

| | |
|---|---|
| Permiso | `links:read` |
| Respuesta | `200 <link>` |
| Errores | 400 id no es UUID · 401 · **404** no existe o es de otro comercio |

### 4.5 `GET /v1/payment-links/:id/history` · historial de estados

| | |
|---|---|
| Permiso | `links:read` |
| Respuesta | `200 { "items": [...] }` en orden cronológico |

```json
{ "items": [
  { "linkId": "116c3e15-...", "from": null, "to": "ACTIVE", "changedBy": "gerente@m-42",
    "reason": "created", "requestId": "87873337-...", "changedAt": "2026-12-01T23:54:25.161Z" }
]}
```

`reason` puede ser `created`, `paid`, `cancelled` o `expired`. La tabla es de solo inserción: nadie puede editar ni borrar el historial.

### 4.6 `POST /v1/payment-links/:id/cancel` · cancelar un link

| | |
|---|---|
| Permiso | `links:cancel` -> **gerente** |
| Cuerpo | Ninguno |
| Respuesta | `200 <link>` con `status: CANCELLED`. **Idempotente:** cancelar uno ya cancelado devuelve 200 igual |
| Errores | 401 · 403 · 404 · **409** si está `PAID` o `EXPIRED` |

---

### 4.7 `POST /v1/payments` · cobrar

| | |
|---|---|
| Permiso | `payments:create` -> **api_client**, gerente |
| Header obligatorio | `Idempotency-Key`: 8 a 64 caracteres `A-Z a-z 0-9 _ -`. Recomendado: un UUID por operación |

**Cuerpo:**

| Campo | Tipo | Obligatorio | Regla |
|---|---|:-:|---|
| `merchantId` | string | Sí | Debe ser **igual** al `merchant_id` del token, si no -> 403 |
| `amount` | entero | Sí | Centavos, 1 a 1 000 000 000. Si paga un link, igual al monto del link |
| `currency` | string | Sí | `MXN` o `USD`. Si paga un link, igual a la del link |
| `reference` | string | Sí | 1 a 64, `A-Z a-z 0-9 . _ : -`. Tu referencia (número de pedido) |
| `cardToken` | string | Sí | `tok_` + 3 a 64 caracteres. **Token del procesador, nunca el número de tarjeta** |
| `paymentLinkId` | UUID | | Si el cobro paga un link |

```json
{ "merchantId": "m-42", "amount": 15000, "currency": "MXN", "reference": "pedido-1001",
  "cardToken": "tok_approve", "paymentLinkId": "116c3e15-e285-4301-a736-c2854072809d" }
```

**Respuestas:**

| HTTP | `status` | Cuándo |
|---|---|---|
| **201** | `APPROVED` | El banco aprobó. Trae `authorizationCode` y `responseCode: "00"` |
| **201** | `DECLINED` | El banco rechazó (resultado de negocio, no error). Trae `declineReason` y `responseCode` |
| **202** | `PENDING_REVERSAL` | El banco no respondió en 5 s o falló. **No se sabe si cobró**, así que se agenda un reverso automático. Consulta el cobro después |

```json
{
  "id": "0c3c90a8-9930-4a2b-94b0-b1d8c9c1f5de",
  "merchantId": "m-42",
  "paymentLinkId": "116c3e15-e285-4301-a736-c2854072809d",
  "amount": 15000, "currency": "MXN", "reference": "doc-1",
  "status": "APPROVED",
  "declineReason": null,
  "responseCode": "00",
  "authorizationCode": "0C3C90",
  "createdAt": "2026-12-01T23:54:25.239Z"
}
```

| Campo | Significado |
|---|---|
| `responseCode` | Código de respuesta ISO 8583 (campo 39): `00` aprobado, `51` fondos insuficientes… |
| `authorizationCode` | Código de autorización del emisor (ISO 8583 campo 38). Solo en `APPROVED` |
| `declineReason` | Motivo legible del rechazo: `insufficient_funds`… |

**Idempotencia (lo más importante de este endpoint):**

| Repites la petición con… | Resultado |
|---|---|
| Misma llave y mismo cuerpo | **La misma respuesta guardada**, mismo `id`. No se cobra dos veces |
| Misma llave y cuerpo distinto | **422** `IDEMPOTENCY_KEY_REUSED` |
| Misma llave mientras el primero sigue en proceso | **409** `IDEMPOTENCY_IN_PROGRESS`. Reintenta en unos segundos |
| Llave nueva | Un cobro nuevo |

**Errores:**

| HTTP | `error` | Causa |
|---|---|---|
| 400 | `BAD_REQUEST` | Falta `Idempotency-Key`, campo inválido o campo no permitido (`pan`, `cvv`…) |
| 401 | `UNAUTHORIZED` | Token faltante o inválido |
| 403 | `FORBIDDEN` | El rol no puede cobrar |
| 403 | `MERCHANT_MISMATCH` | `merchantId` del cuerpo ≠ comercio del token |
| 403 | `MERCHANT_NOT_ACTIVE` | Comercio suspendido |
| 404 | `NOT_FOUND` | `paymentLinkId` no existe o es de otro comercio |
| 409 | `LINK_NOT_PAYABLE` | El link no está `ACTIVE` (pagado, vencido, cancelado) o ya tiene un cobro en curso |
| 409 | `IDEMPOTENCY_IN_PROGRESS` | Ver tabla de idempotencia |
| 422 | `IDEMPOTENCY_KEY_REUSED` | Ver tabla de idempotencia |
| 422 | `AMOUNT_MISMATCH` | Monto o moneda distintos a los del link |
| 429 | `RATE_LIMITED` | Más de 120 peticiones/min del comercio |
| 502 | `ACQUIRER_UNAVAILABLE` | El adquirente no está disponible antes de intentar el cargo |

**Tarjetas de prueba (simulador local):**

| `cardToken` | Resultado |
|---|---|
| `tok_approve` (o cualquier otro `tok_*`) | 201 `APPROVED` |
| `tok_decline` | 201 `DECLINED`, `responseCode: "51"` |
| `tok_timeout` | 202 `PENDING_REVERSAL`; el worker lo deja en `REVERSED` |
| `tok_timeout_late_approve` | 202; el banco sí cobró y el reverso lo devuelve |
| `tok_error` | 202; el adquirente respondió 500 |

### 4.8 `GET /v1/payments` · listar cobros

| | |
|---|---|
| Permiso | `payments:read` -> todos los roles |
| Query | `limit` 1–100 (default 20) |
| Respuesta | `200 { "items": [ <cobro>, ... ] }` |

### 4.9 `GET /v1/payments/:id` · ver un cobro

| | |
|---|---|
| Permiso | `payments:read` |
| Respuesta | `200 <cobro>`. Nunca incluye datos de tarjeta |
| Errores | 400 id no es UUID · 401 · 404 |

Estados posibles: `PENDING`, `APPROVED`, `DECLINED`, `PENDING_REVERSAL`, `REVERSED`, `REVERSAL_FAILED`, `CANCELLED`.

### 4.10 `POST /v1/payments/:id/cancel` · cancelar un cobro (void)

| | |
|---|---|
| Permiso | `payments:cancel` -> **gerente** |
| Cuerpo | Ninguno |
| Respuesta | `200 <cobro>` con `status: CANCELLED`. Idempotente: repetirlo devuelve 200 igual |
| Efecto | Anula la autorización ante el adquirente y publica el evento; settlement registra un `DEBIT` |
| Errores | 401 · 403 · 404 · **409** `INVALID_STATE_TRANSITION` si no está `APPROVED` (por ejemplo, `DECLINED`) |

---

### 4.11 `GET /v1/audit-logs` · bitácora

| | |
|---|---|
| Permiso | `audit:read` -> **auditor**, gerente |
| Query | `limit` 1–100 |
| Respuesta | `200 { "items": [...] }`, más recientes primero |

```json
{ "items": [
  { "id": 15, "actorId": "gerente@m-42", "actorRoles": ["gerente"], "action": "payment.cancelled",
    "resourceType": "payment", "resourceId": "0c3c90a8-...", "requestId": "8e11fb0e-...",
    "details": {}, "createdAt": "2026-12-01T23:54:25.313Z" }
]}
```

### 4.12 `GET /v1/merchants/me/balance` · saldo (servicio `monetix-worker-settlement`, puerto 3101)

Este endpoint no es de este repositorio: lo sirve el worker de settlement, con su propia base. En producción ambos comparten el mismo dominio y ALB (`/v1/merchants/me` va al worker).

| | |
|---|---|
| Permiso | `balance:read` -> **auditor**, gerente |
| Respuesta | `200` saldo neto por moneda, ya descontada la comisión |
| Ojo | Se actualiza **unos segundos después** del cobro, cuando llega el evento de Kafka (consistencia eventual) |

```json
{ "merchantId": "m-42", "balances": [ { "currency": "MXN", "amount": 112905, "updatedAt": "2026-12-01T23:54:25.277Z" } ] }
```

---

## 5. Resumen de códigos HTTP

| HTTP | Significa | ¿Reintentar? |
|---|---|---|
| 200 / 201 | Éxito | — |
| 202 | Aceptado, resultado pendiente (reverso agendado) | No: consulta el cobro |
| 400 | Petición mal formada | No: corrige la petición |
| 401 | Sin token o token inválido | Con un token nuevo |
| 403 | Sin permiso, otro comercio o comercio suspendido | No |
| 404 | No existe o no es tuyo | No |
| 409 | Estado no permite la operación, o el original sigue en proceso | Solo `IDEMPOTENCY_IN_PROGRESS`, con la misma llave |
| 413 | Cuerpo > 10 KB | No |
| 422 | Llave reusada con otro cuerpo, o monto distinto al del link | No |
| 429 | Rate limit | Sí, después de `Retry-After` segundos |
| 500 / 502 | Error interno o adquirente caído | Sí, **con la misma `Idempotency-Key`** |

---

## 6. Usar la colección de Postman

### Reglas para el repositorio

| Regla | Cómo se cumple |
|---|---|
| El repo solo tiene placeholders | `postman/environments/local.example.postman_environment.json`. El environment real (`postman/local.postman_environment.json`) está en `.gitignore` |
| Revisar antes de cada commit | Colección y environments: sin tokens en `auth`, headers ni *current values*, sin URLs con usuario y contraseña |
| Escaneo de secretos | Gitleaks en el CI y *push protection* de GitHub activado |
| Endpoint nuevo o cambiado | En el mismo PR: código + `openapi.yaml` + colección. El CI corre la colección con Newman contra la API real |


### 6.1 Si tienes el conector de Postman (ya está en tu cuenta)

La colección **monetix-ms-payment-links** está en tu workspace **My Workspace**. Ábrela en Postman (web o escritorio); solo te falta el environment con los tokens:

```bash
cd monetix-ms-payment-links
npm run postman:env
```

Importa `postman/local.postman_environment.json` (Import -> arrastrar el archivo) y selecciónalo arriba a la derecha (**monetix local (m-42)**). El environment no se sube a la nube a propósito: contiene tokens.

> Las peticiones van a `localhost`. Desde **Postman web** necesitas el **Postman Desktop Agent** abierto (Postman lo pide la primera vez); con la app de escritorio funciona directo.

### 6.2 Sin conector

Import -> `postman/monetix-ms-payment-links.postman_collection.json` y el environment que generaste. Si no puedes correr el script, importa `postman/environments/local.example.postman_environment.json` (solo placeholders) y pega tus tokens.

### 6.3 Orden de uso

1. Levanta la API (`npm run start:api`) y el worker (`cd ../monetix-worker-settlement && npm start`). La primera vez, antes: `npm run keys:generate`.
2. **Genera los tokens** (`npm run postman:env`) e importa el environment. Sin esto todo responde 401.
3. Corre las carpetas en orden: **0 Salud -> 1 Links -> 2 Cobros -> 3 Saldo y bitácora -> 4 Seguridad**. Cada petición guarda ids (`linkId`, `paymentId`) que usan las siguientes, y trae pruebas que validan el código esperado.
4. O todo de una vez: clic derecho en la colección -> **Run collection**.

### 6.4 Variables

| Variable | Dónde | Para qué |
|---|---|---|
| `baseUrl`, `settlementUrl` | environment | URLs de la API y del worker |
| `merchantId` | environment | Comercio de los tokens |
| `tokenGerente`, `tokenApiClient`, `tokenColaborador`, `tokenAuditor` | environment | Un token por rol |
| `tokenOtroComercio` | environment | Gerente de `m-77`, para probar aislamiento |
| `idemKey` | colección | Se genera sola en cada "Cobrar" |
| `linkId`, `paymentId`, `reversalPaymentId`, `linkToCancelId` | colección | Los guardan las pruebas |

### 6.5 Problemas comunes

| Síntoma | Solución |
|---|---|
| `ECONNREFUSED` | El servicio no está corriendo |
| 401 en todo | Tokens vencidos (8 h) o environment no seleccionado: `npm run postman:env` y reimportar |
| 404 en "Ver link" | `linkId` vacío: corre antes "Crear link" |
| 429 | Esperar un minuto |
