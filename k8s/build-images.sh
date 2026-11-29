#!/usr/bin/env bash
# Construye las imágenes que usan los manifiestos (tcg-store/<componente>:dev) desde los siete
# repos, que deben estar clonados uno al lado del otro (ver README.md de la raíz).
#
#   ./k8s/build-images.sh              # todas
#   ./k8s/build-images.sh bff frontend # solo algunas
#
# Docker Desktop (Kubernetes activado) usa estas imágenes directamente. Con kind o minikube
# hay que cargarlas en el clúster: KIND_CLUSTER=<nombre> ./k8s/build-images.sh, o
# minikube image load tcg-store/<componente>:dev
set -euo pipefail

BACKEND="$(cd "$(dirname "$0")/.." && pwd)"
REPOS="$(cd "$BACKEND/.." && pwd)"
TAG="${TAG:-dev}"
# La URL del BFF que usa el navegador queda dentro de la imagen del frontend.
GRAPHQL_URL="${NEXT_PUBLIC_GRAPHQL_URL:-http://localhost:4000/graphql}"

build() {
  local name="$1"; shift
  echo "==> tcg-store/$name:$TAG"
  docker build -t "tcg-store/$name:$TAG" "$@"
  if [ -n "${KIND_CLUSTER:-}" ]; then
    kind load docker-image "tcg-store/$name:$TAG" --name "$KIND_CLUSTER"
  fi
}

ALL=(catalog-service users-service orders-service inventory-service notifications-service mcp-server bff frontend)
SELECTED=("${@:-${ALL[@]}}")

for name in "${SELECTED[@]}"; do
  case "$name" in
    catalog-service)       build "$name" "$REPOS/TCGCatalogService" ;;
    users-service)         build "$name" "$REPOS/TCGUserService" ;;
    orders-service)        build "$name" "$REPOS/TCGOrderService" ;;
    inventory-service)     build "$name" "$REPOS/TCGInventoryService" ;;
    notifications-service) build "$name" "$REPOS/TCGNotificationService" ;;
    mcp-server)            build "$name" -f "$BACKEND/mcp-server/Dockerfile" "$BACKEND" ;;
    bff)                   build "$name" -f "$BACKEND/bff/Dockerfile" "$BACKEND" ;;
    frontend)              build "$name" --build-arg "NEXT_PUBLIC_GRAPHQL_URL=$GRAPHQL_URL" "$REPOS/TCGFrontend" ;;
    *) echo "componente desconocido: $name (opciones: ${ALL[*]})" >&2; exit 1 ;;
  esac
done
