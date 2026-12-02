# CI/CD y despliegue (borrador)

> Valores de AWS ficticios. Nada se ejecutó contra una cuenta real. Lo probado: la imagen Docker (modos `migrate` y `api`, usuario no root, sistema de archivos de solo lectura, 0 vulnerabilidades HIGH/CRITICAL con Trivy) y el CI en GitHub Actions.

## 1. Dónde vive cada cosa

| Qué | Dónde |
|---|---|
| Código, pruebas, `Dockerfile`, `docker-compose.yml` (desarrollo local), CI | **Este repo** |
| Manifiestos de Kubernetes por ambiente, Argo CD, IAM, roles de base de datos | **[monetix-platform-deploy](https://github.com/setJoseEstrada/monetix-platform-deploy)** (GitOps) |

El repo de la API es **exclusivo de la API**. Cómo y dónde corre lo declara el repo de despliegue.

## 2. Flujo

```
feature/* ─► develop ─► PR a main ──► ci.yml: tipos · unitarias · e2e · Newman · OpenAPI · Gitleaks · Trivy
merge a main
release.yml (a mano, por ambiente)          monetix-platform-deploy               EKS
  OIDC → push a ECR (tag = commit) ──► PR: newTag = commit ──► CI: kustomize + kubeconform
                                         aprobación y merge a main ──► Argo CD sincroniza
                                                                        pod: initContainer migrate → api
```

- **Desplegar = merge de un PR** en el repo de despliegue. **Rollback = `git revert`** de ese commit.
- Este repo **no tiene acceso al clúster**: su rol de AWS solo puede subir imágenes a ECR.

## 3. Workflows de este repo

| Workflow | Cuándo corre | Qué hace |
|---|---|---|
| `ci.yml` | Push a `main` y PR hacia `main` | Tipos, unitarias, e2e con PostgreSQL/Redis/Kafka en el runner, colección de Postman con Newman, OpenAPI, Gitleaks, build + Trivy |
| `release.yml` | **A mano** y solo si existe `AWS_RELEASE_ROLE_ARN` (hoy apagado) | Imagen a ECR + PR con la etiqueta nueva en el repo de despliegue |

## 4. Qué se configura en GitHub (este repo)

| Tipo | Nombre | Ejemplo ficticio |
|---|---|---|
| Variable | `AWS_REGION` | `us-east-1` |
| Variable | `AWS_ACCOUNT_ID` | `123456789012` |
| Variable | `AWS_RELEASE_ROLE_ARN` | `arn:aws:iam::123456789012:role/github-release-ms-payment-links` (solo push a ECR) |
| Secreto | `PLATFORM_DEPLOY_TOKEN` | GitHub App o token fine-grained que **solo abre PRs** en el repo de despliegue |
| Environment | `qa`, `production` | `production` con aprobación manual |

Ninguna llave de AWS se guarda en GitHub: OIDC entrega credenciales temporales por ejecución.

## 5. Migraciones

| Forma | Cómo | Cuándo |
|---|---|---|
| **initContainer** (por defecto) | Definido en el repo de despliegue (`apps/payment-links/base/deployment-api.yaml`) | Migraciones cortas. Si falla, el pod no arranca y las réplicas viejas siguen sirviendo |
| **Job** previo | `apps/payment-links/optional/job-migrate.yaml` en el repo de despliegue | Migraciones largas o aprobadas aparte |
| **Al arrancar la app** | `MIGRATIONS_ON_START=true` | Local, pruebas o plan B. Protegido con `pg_advisory_lock` |

Regla: migraciones **compatibles hacia atrás** (*expand / contract*), porque durante el rollout conviven réplicas viejas y nuevas.

## 6. Probar la imagen en local

```bash
docker compose --profile app up -d --build --wait     # la misma imagen, en modo api
```

Con `NODE_ENV=production` la app exige Secrets Manager; en local usa `development`.
