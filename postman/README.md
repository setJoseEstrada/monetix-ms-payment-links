# Colección de Postman · monetix-ms-payment-links

Cómo probar la API desde Postman en tu máquina. **Primero se genera el token y después se usa en las peticiones.**

| Archivo | Qué es |
|---|---|
| `monetix-ms-payment-links.postman_collection.json` | La colección: 29 peticiones en 5 carpetas |
| `local.postman_environment.json` | Lo generas tú con `npm run postman:env`. Trae las URLs y un token por rol. **No se sube a git** |
| *(en Postman)* | La misma colección está en el workspace personal del autor y se **reemplaza desde este archivo**: el archivo del repo es la fuente de verdad |
| `environments/local.example.postman_environment.json` | Mismo environment pero **solo con placeholders**: el que sí vive en el repo |

---

## 1. Levanta el servicio

Desde la raíz del proyecto. **La primera vez** (con la opción Docker `--profile app` las llaves ya se crearon solas):

```bash
npm install
cp .env.desarrollo .env     # postman:env y la API leen este archivo
npm run keys:generate       # crea keys/jwt-private.pem (firma los tokens) y keys/jwt-public.pem (la API valida)
```

Luego:

```bash
docker compose up -d --wait postgres redis kafka
docker compose run --rm kafka-init
npm run start:api           # terminal 1 -> http://localhost:3100
cd ../monetix-worker-settlement && npm start   # terminal 2 -> http://localhost:3101 (ver su README)
```

Comprueba: abre http://localhost:3100/health en el navegador -> `{"status":"ok"}`.

## 2. Genera los tokens (paso obligatorio)

Todas las rutas, salvo `/health`, piden un **JWT** en el header `Authorization: Bearer <token>`. En producción lo emite el proveedor de identidad; en local lo firmas tú con la llave de `keys/`. **Requisito:** haber corrido `npm run keys:generate` (paso 1); si no, el comando falla con `ENOENT ... keys/jwt-private.pem`.

### Opción A · Todos los roles de una vez (recomendada)

```bash
npm run postman:env
```

Crea `postman/local.postman_environment.json` con:

| Variable | Contenido |
|---|---|
| `baseUrl` | `http://localhost:3100` (API) |
| `settlementUrl` | `http://localhost:3101` (monetix-worker-settlement) |
| `merchantId` | `m-42` |
| `tokenGerente` | Puede todo: crear y cancelar links, cancelar cobros |
| `tokenApiClient` | El backend del comercio: cobrar y consultar |
| `tokenColaborador` | Solo ver links y cobros |
| `tokenAuditor` | Solo lectura: links, cobros, saldo y bitácora |
| `tokenOtroComercio` | Gerente de `m-77`, para probar el aislamiento entre comercios |

Los tokens duran **8 horas**. Para otro comercio o duración:

```bash
npm run postman:env -- --merchant m-77 --ttl 2h
```

### Opción B · Un token a mano

```bash
npm run -s token -- --merchant m-42 --roles gerente --ttl 8h
```

Copia el texto que imprime (empieza con `eyJ...`) y pégalo en Postman, en la variable del rol que quieras (por ejemplo `tokenGerente`), o en la pestaña **Authorization -> Bearer Token** de una petición.

## 3. Importa en Postman

1. **Import** (arriba a la izquierda) -> arrastra los dos archivos de esta carpeta.
2. Arriba a la derecha, en el selector de environments, elige **monetix local (m-42)**.
3. Abre la colección **monetix-ms-payment-links**.

Si los tokens vencen (respuesta `401`), vuelve a correr `npm run postman:env` y reimporta el environment (Postman pregunta si reemplazarlo: sí).

## 4. Corre las carpetas en orden

Cada petición ya trae su token correcto en **Authorization**, y sus pruebas guardan ids (`linkId`, `paymentId`) que usan las siguientes. Por eso conviene ir en orden, o usar **Run collection** para correrla completa.

| Carpeta | Qué demuestra | Token que usa |
|---|---|---|
| **0 · Salud** | La API y settlement están arriba | ninguno |
| **1 · Links de pago** | Crear, listar, ver, historial, pagar y cancelar un link | gerente (pagar: api_client) |
| **2 · Cobros** | Aprobado, **mismo cobro repetido sin doble cargo**, llave reusada (422), rechazado, timeout -> reverso, error del adquirente, cancelación | api_client (cancelar: gerente) |
| **3 · Saldo y bitácora** | El saldo que abonó settlement y la bitácora de auditoría | auditor |
| **4 · Seguridad** | Lo que **debe** fallar: sin token 401, rol sin permiso 403, otro comercio 403/404, datos de tarjeta 400, sin Idempotency-Key 400 | varios |

### Reglas de la API que conviene saber

- **Montos en centavos:** `15000` = $150.00 MXN.
- **`Idempotency-Key`** es obligatorio en `POST /v1/payments`. La colección genera uno nuevo en cada "Cobrar". "Repetir el MISMO cobro" reusa el anterior y devuelve la misma respuesta sin cobrar otra vez.
- **Tarjetas:** nunca se manda el número. Se usa un token del procesador. Los del simulador son:

  | `cardToken` | Resultado |
  |---|---|
  | `tok_approve` | 201 APPROVED |
  | `tok_decline` | 201 DECLINED (fondos insuficientes, código 51) |
  | `tok_timeout` | 202 PENDING_REVERSAL tras 5 s; el worker lo reversa |
  | `tok_timeout_late_approve` | Igual, pero el banco sí cobró: el reverso lo devuelve |
  | `tok_error` | El adquirente responde 500: se agenda reverso |

- **Saldo:** se actualiza unos segundos después del cobro, cuando settlement recibe el evento de Kafka. Si lo consultas al instante y no cambió, espera y repite.
- **Aislamiento:** el comercio sale del token, no del cuerpo. Un token de `m-42` nunca ve ni toca datos de `m-77`.
- **El `url` del link** (`/l/...`) es la dirección que vería el cliente final. La página de pago no está en este servicio; para pagar el link se usa "Pagar el link (api_client)".

## 5. Endpoints

| Método | Ruta | Permiso | Roles |
|---|---|---|---|
| GET | `/health` | público | — |
| POST | `/v1/payment-links` | `links:create` | gerente |
| GET | `/v1/payment-links` · `/:id` · `/:id/history` | `links:read` | todos |
| POST | `/v1/payment-links/:id/cancel` | `links:cancel` | gerente |
| POST | `/v1/payments` | `payments:create` | gerente, api_client |
| GET | `/v1/payments` · `/:id` | `payments:read` | todos |
| POST | `/v1/payments/:id/cancel` | `payments:cancel` | gerente |
| GET | `/v1/audit-logs` | `audit:read` | auditor, gerente |
| GET | `/v1/merchants/me/balance` (puerto 3101) | `balance:read` | auditor, gerente |

## 6. Problemas comunes

| Respuesta | Causa | Solución |
|---|---|---|
| `Could not send request` / `ECONNREFUSED` | La API o settlement no están corriendo | Paso 1 |
| `401` en todo | Token vencido o no seleccionaste el environment | `npm run postman:env`, reimporta y selecciónalo |
| `403` | El rol no tiene ese permiso | Revisa la tabla de endpoints |
| `404` con un id que existe | El id es de otro comercio, o `linkId` está vacío | Corre antes "Crear link" |
| `409` | Transición inválida (cancelar algo ya cancelado) | Crea uno nuevo |
| `429` | Rate limit: 120 peticiones por minuto por comercio | Espera un minuto |
