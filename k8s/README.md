# k8s

El proyecto completo en Kubernetes, en el namespace `tcg-store`. Son los mismos componentes
y conexiones que `docker-compose.yml`, así que la tienda queda en las mismas URLs:

| | URL |
|---|---|
| Tienda | http://localhost:3000 |
| BFF (GraphQL) | http://localhost:4000/graphql |
| Mailpit (correos) | http://localhost:8025 |
| RabbitMQ (panel) | `kubectl -n tcg-store port-forward svc/rabbitmq 15672` → http://localhost:15672 |

## Qué hay

| Carpeta | Contenido |
|---|---|
| `apps/` | Un Deployment + Service por componente: los 5 microservicios, `mcp-server`, `bff` y `frontend` |
| `infra/` | MongoDB, PostgreSQL, Redis y RabbitMQ (StatefulSet con volumen) y Mailpit |
| `jobs/` | Carga de datos: producto sellado, cartas de pokemontcg.io y stock inicial |
| `kustomization.yaml` | Junta todo, crea el ConfigMap `tcg-config` (direcciones internas) y el Secret `tcg-secrets` |
| `build-images.sh` | Construye las imágenes `tcg-store/<componente>:dev` desde los siete repos |

Decisiones:

- **Kustomize** (viene con `kubectl`, `apply -k`) en vez de Helm: no hay que instalar nada más.
- **Las bases de datos son StatefulSets simples**, una réplica cada una: alcanza para desarrollo
  y para la demo. En producción se usarían servicios gestionados u operadores.
- **Cada Service se llama igual que en docker-compose** (`catalog-service`, `rabbitmq`…), así
  que las variables de entorno de los servicios son las mismas.
- **Probes:** los microservicios exponen el health check estándar de gRPC (`grpc.health.v1`),
  que Kubernetes consulta directamente; `bff` y `mcp-server` exponen `GET /health`.
- **Orden de arranque:** Kubernetes no tiene `depends_on`. Cada pod espera a sus bases de datos
  con un initContainer, y si igual se cae (por ejemplo, `notifications-service` o
  `inventory-service` al perder RabbitMQ), Kubernetes lo reinicia.
- **Réplicas:** `bff` corre con 2 (no guarda estado). `mcp-server` con 1 y estrategia
  `Recreate`, porque guarda las conversaciones y las acciones por confirmar en memoria.
- **Sin Ingress:** `frontend`, `bff` y `mailpit-web` son Services `LoadBalancer`, que Docker
  Desktop publica en `localhost`. Así no hace falta instalar un ingress controller.

## Levantarlo (Docker Desktop)

Requisitos: Docker Desktop con Kubernetes activado (Settings → Kubernetes → Enable Kubernetes,
modo **kubeadm**). Docker Desktop usa las imágenes locales, así que no hace falta un registry.
Si `docker compose` está corriendo, bájalo antes (`docker compose down`): usan los mismos puertos.

```bash
# desde TCGBackend/
kubectl config use-context docker-desktop

cp k8s/secrets.env.example k8s/secrets.env   # o: cp .env k8s/secrets.env
./k8s/build-images.sh                         # construye las 8 imágenes (tarda la primera vez)
kubectl apply -k k8s/                         # crea todo

kubectl -n tcg-store get pods -w              # espera a que todos estén Running y 1/1 (2-3 min)
kubectl apply -k k8s/jobs/                    # carga los datos
kubectl -n tcg-store wait --for=condition=complete job --all --timeout=30m
```

Abre http://localhost:3000.

## Tareas comunes

```bash
# Ver los logs de un componente
kubectl -n tcg-store logs deploy/orders-service -f

# Cambiaste código: reconstruye la imagen y reinicia sus pods
./k8s/build-images.sh bff
kubectl -n tcg-store rollout restart deploy/bff

# Cambiaste k8s/secrets.env: aplica y reinicia para que los pods lo lean
kubectl apply -k k8s/ && kubectl -n tcg-store rollout restart deploy

# Escalar el BFF
kubectl -n tcg-store scale deploy/bff --replicas=3

# Volver a cargar los datos
kubectl delete -k k8s/jobs/ && kubectl apply -k k8s/jobs/

# Borrar todo, incluidas las bases de datos (los volúmenes viven en el namespace)
kubectl delete namespace tcg-store
```

## Otros clústeres

- **kind:** crea el clúster y carga las imágenes con `KIND_CLUSTER=<nombre> ./k8s/build-images.sh`.
  Para los `LoadBalancer`, instala [cloud-provider-kind](https://github.com/kubernetes-sigs/cloud-provider-kind)
  o usa `kubectl port-forward` (abajo).
- **minikube:** `eval $(minikube docker-env)` antes de `build-images.sh` para construir dentro de
  minikube, y `minikube tunnel` en otra terminal para los `LoadBalancer`.
- **Sin LoadBalancer:** en dos terminales,
  `kubectl -n tcg-store port-forward svc/frontend 3000` y `kubectl -n tcg-store port-forward svc/bff 4000`.

Si la tienda no queda en `localhost:3000`, ajusta `CORS_ORIGINS` en `kustomization.yaml` y la URL
del BFF de la imagen del frontend: `NEXT_PUBLIC_GRAPHQL_URL=http://<host>:4000/graphql ./k8s/build-images.sh frontend`.
