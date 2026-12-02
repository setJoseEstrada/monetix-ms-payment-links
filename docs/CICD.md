# CI/CD y despliegue en AWS EKS (borrador)

> **Borrador para el futuro.** Todos los valores entre `<...>`, cuentas, ARNs y dominios son ficticios. Nada de esto se ejecutó contra una cuenta real. Lo que sí se probó localmente: la imagen Docker (modos `migrate` y `api`, usuario no root, sistema de archivos de solo lectura) y el CI con el mismo `docker-compose.yml`.

## 1. Qué hay en el repositorio

| Archivo | Para qué |
|---|---|
| `Dockerfile` | Imagen multi-stage: compila TypeScript y deja solo `dist/` y dependencias de producción. Corre como `node` (uid 1000) con `tini` como PID 1 |
| `docker/entrypoint.sh` | Un binario, dos modos: `migrate` y `api`. Settlement tiene su propio repo y pipeline (`monetix-worker-settlement`) |
| `src/migrate.ts` | Proceso de migración independiente (con advisory lock). Sale con código 0 o 1 |
| `.github/workflows/ci.yml` | En cada PR: tipos, unitarias, e2e (con docker compose), gitleaks, build de imagen y escaneo con Trivy |
| `.github/workflows/cd.yml` | En `main`: OIDC → ECR → EKS, con aprobación manual, rollout, smoke test y rollback automático |
| `deploy/k8s/*.yaml` | Namespace, ServiceAccount, ConfigMap, Deployment de la API con initContainer de migración, Service, Ingress (ALB, WAF, TLS), HPA, PDB y Job de migración alternativo |
| `deploy/aws/*.json` | Política IAM del pod, trust de Pod Identity, trust de GitHub OIDC y forma del secreto |

## 2. Migraciones: tres formas, una variable

| Forma | Cómo | Cuándo usarla |
|---|---|---|
| **initContainer** (por defecto en EKS) | `args: ["migrate"]` en `deployment-api.yaml`. Corre antes que la API en cada pod nuevo | Migraciones cortas. Si falla, el pod no arranca y el rollout se detiene; las réplicas anteriores siguen sirviendo |
| **Job** previo al rollout | `deploy/k8s/job-migrate.yaml` y el paso comentado en `cd.yml` | Migraciones largas o cuando se quiere aprobar la migración por separado |
| **Al arrancar la app** | `MIGRATIONS_ON_START=true` en el ConfigMap o `.env` | Local, pruebas o plan B. La app migra en el arranque, protegida con `pg_advisory_lock` |

`MIGRATIONS_ON_START` vive en `src/shared/config/config.ts`. Local: `true`. EKS: `false` (migra el initContainer).

Regla para migraciones en producción con rolling update: **siempre compatibles hacia atrás** (*expand / contract*). Primero se agregan columnas o tablas; se quitan en un deploy posterior, cuando ninguna réplica vieja las use.

## 3. Qué se necesita en AWS (una sola vez)

| # | Recurso | Detalle |
|---|---|---|
| 1 | **ECR** repositorio `ms-payment-links` | Escaneo al subir, etiquetas inmutables |
| 2 | **EKS** clúster | Add-ons: *EKS Pod Identity Agent*, *AWS Load Balancer Controller*, *metrics-server* (para HPA) |
| 3 | **RDS PostgreSQL 16** Multi-AZ + **RDS Proxy** | Cifrado con KMS, TLS, usuario `ms_payment_links_app` con permisos mínimos. La app entra por el proxy (`DB_HOST`); el migrador va directo a la instancia (`DB_MIGRATION_HOST`) porque el advisory lock fija la conexión en el proxy |
| 4 | **MSK** (Kafka) | TLS + IAM auth. Tópico `payment.status-changed` (dueño: este servicio; 3 particiones, RF 3). Cada consumidor tiene su propia DLQ. *Pendiente en código:* configurar SASL/OAUTHBEARER con `aws-msk-iam-sasl-signer-js` en kafkajs |
| 5 | **ElastiCache Redis** | Cifrado en tránsito (`rediss://`) |
| 6 | **KMS** llave propia (CMK) | Cifra el secreto; key policy solo para el rol del pod y administradores |
| 7 | **Secrets Manager**: dos secretos de este servicio | `monetix/ms-payment-links/production` (API: contraseña de `ms_payment_links_app`, llave pública JWT, llave del adquirente) · `monetix/ms-payment-links/production/migrator` (contraseña de `monetix_migrator`, solo para la migración). Rotación automática |
| 7b | **Roles de PostgreSQL** | `deploy/db/create-roles.sql`, con el usuario maestro de RDS, una vez. Los GRANT los aplica la migración |
| 8 | **IAM rol del pod** | Trust: `deploy/aws/pod-role-trust-pod-identity.json` · Política: `deploy/aws/pod-role-policy.json` |
| 9 | **Pod Identity association** | `aws eks create-pod-identity-association --cluster-name <cluster> --namespace payments --service-account ms-payment-links --role-arn <rol-del-pod>` |
| 10 | **IAM OIDC de GitHub** + rol de deploy | Trust: `deploy/aws/github-oidc-trust.json`. Permisos: push a ECR y `eks:DescribeCluster`; acceso al clúster con una *access entry* limitada al namespace `payments` |
| 11 | **ACM** certificado + **WAF** web ACL | Reglas administradas de AWS, rate-based rule por IP |
| 12 | **Route 53** | `api.payments.monetix.example` → ALB |

## 4. Qué se configura en GitHub

> **Estado actual:** el CI corre solo en `main`: push a `main` y pull requests hacia `main` (no en `develop` ni `feature/*`; no necesita AWS: levanta PostgreSQL, Redis y Kafka dentro del runner). El CD está **apagado**: solo se lanza a mano y el job se salta si `AWS_DEPLOY_ROLE_ARN` no existe. Al tener la infraestructura, se configuran las variables de abajo y se reactiva el disparador `workflow_run` en `cd.yml`.


**Variables** del repositorio (no son secretas):

| Variable | Ejemplo ficticio |
|---|---|
| `AWS_REGION` | `us-east-1` |
| `AWS_ACCOUNT_ID` | `123456789012` |
| `AWS_DEPLOY_ROLE_ARN` | `arn:aws:iam::123456789012:role/github-deploy-ms-payment-links` |
| `ECR_REPOSITORY` | `ms-payment-links` |
| `EKS_CLUSTER` | `monetix-prod` |

**Environment** `production` con *required reviewers*: el deploy espera una aprobación.

**Secretos:** ninguno de AWS. OIDC entrega credenciales temporales por ejecución. Así no hay access keys que se puedan filtrar, como pasó con el `sk_live` de la Parte B.

## 5. Valores que hay que cambiar

| Dónde | Valor ficticio | Por |
|---|---|---|
| `deploy/k8s/*.yaml` | `<AWS_ACCOUNT_ID>` | Cuenta real (el CD lo reemplaza con la variable) |
| `configmap.yaml` | `DB_HOST`, `REDIS_URL`, `KAFKA_BROKERS` | Endpoints reales de RDS Proxy, ElastiCache y MSK |
| `configmap.yaml` | `JWT_ISSUER`, `JWT_AUDIENCE` | Datos del IdP (Cognito u otro) |
| `configmap.yaml` | `AWS_SECRET_ID` | Nombre real del secreto |
| `configmap.yaml` | `PAYMENT_LINK_BASE_URL` | Dominio real del checkout |
| `ingress.yaml` | `certificate-arn`, `wafv2-acl-arn`, `host` | ACM, WAF y dominio reales |
| `deploy/aws/*.json` | `<kms-key-id>`, `<msk-cluster-name>`, `<github-org>` | Reales |
| `cd.yml` | `https://api.payments.monetix.example/health` | URL real del smoke test |

## 6. Flujo completo

```
PR ──► ci.yml: tipos · unitarias · e2e (compose) · gitleaks · build + Trivy
merge a main ──► cd.yml (HOY APAGADO: solo manual y se salta si no hay variables de AWS)
   OIDC → rol temporal → build → push a ECR (tag = commit)
   aprobación manual (environment: production)
   kubectl apply -k deploy/k8s
      └─ pod nuevo: initContainer "migrate" (advisory lock) → api
   rollout status (maxUnavailable 0) → smoke test /health
   si falla → kubectl rollout undo
```

## 7. Probar la imagen en local

```bash
docker build -t ms-payment-links:local .
docker compose up -d --wait postgres redis kafka
docker run --rm --network monetix-ms-payment-links_default --env-file <archivo.env> ms-payment-links:local migrate
docker run --rm --network monetix-ms-payment-links_default -p 127.0.0.1:3200:3000 --env-file <archivo.env> --read-only ms-payment-links:local api
```

Para el `archivo.env` usa los valores de `.env.example` con `DB_HOST=postgres`, `DB_PORT=5432`, `REDIS_URL=redis://redis:6379`, `KAFKA_BROKERS=kafka:9092` y `NODE_ENV=development`. Con `NODE_ENV=production` la app exige Secrets Manager.
