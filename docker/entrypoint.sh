#!/bin/sh
# Un solo binario, dos modos. Uso: docker run <imagen> api | migrate
#
#   migrate     aplica migraciones y termina (initContainer o Job de Kubernetes)
#   api         API de pagos + relay del outbox + jobs
#
# Settlement vive en su propio repositorio: monetix-worker-settlement.
#
# MIGRATIONS_ON_START=true hace que la api migre al arrancar (con advisory lock).
# En EKS se deja en false: migra el initContainer antes de que el pod reciba tráfico.
set -eu

case "${1:-api}" in
  migrate)
    exec node dist/src/migrate.js
    ;;
  api)
    exec node dist/src/main.js
    ;;
  *)
    exec "$@"
    ;;
esac
