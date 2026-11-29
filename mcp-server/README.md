# mcp-server

TypeScript (Node.js 22). Las **herramientas (tools)** que usa el agente de IA, expuestas
como un **servidor MCP** estándar. Cada tool llama por gRPC a los microservicios.
Puerto **4100**.

> **¿Qué es MCP?** *Model Context Protocol* es un estándar para conectar herramientas a una
> IA, como un "enchufe universal": cualquier cliente MCP (Gemini CLI, Claude Code, o
> nuestro propio agente) puede ver la lista de tools, sus parámetros, y llamarlas.

Además corre el **agente de IA** (`POST /chat`): recibe el mensaje del cliente, conversa
con Gemini y ejecuta las tools que Gemini le pide.

## Tools

| Tool | Servicio · RPC | Tipo |
|---|---|---|
| `search_products` | catalog · `SearchProducts` + inventory · `GetStocks` | lectura |
| `get_products` | catalog · `GetProducts` + inventory · `GetStocks` | lectura |
| `check_stock` | inventory · `GetStocks` | lectura |
| `get_cart` | orders · `GetCart` | lectura |
| `add_to_cart`, `update_cart_item`, `clear_cart` | orders · `AddCartItem`, `UpdateCartItem`, `ClearCart` | escritura reversible |
| `checkout` | orders · `Checkout` | **requiere confirmación** |
| `get_order`, `list_orders` | orders · `GetOrder`, `ListOrders` | lectura |
| `list_notifications` | notifications · `ListNotifications` | lectura |
| `list_low_stock` | notifications (alertas) + inventory | solo admin, lectura |
| `set_stock` | inventory · `SetStock` | solo admin, **requiere confirmación** |
| `set_product_price` | catalog · `SetProductPrice` | solo admin, **requiere confirmación** |
| `update_product` | catalog · `UpdateProduct` (nombre, descripción, imagen) | solo admin, **requiere confirmación** |
| `create_sealed_product` | catalog · `CreateProduct` + inventory · `SetStock` | solo admin, **requiere confirmación** |
| `create_card_listing` | catalog · `CreateProduct` + inventory · `SetStock` | solo admin, **requiere confirmación** |

`search_products` y `get_products` solo devuelven productos con precio, salvo para admins,
que también ven los que no tienen (`price_usd: null`) y pueden pedir solo esos con `unpriced_only`.

Las tools de catálogo del admin no sirven para las **cartas importadas** (inglés, Near Mint,
de pokemontcg.io): sus datos y precio los pone el import. Sí sirven para el producto sellado y
para las publicaciones que crea el staff. `create_card_listing` crea otra versión de una carta
del catálogo (otra condición, idioma o gradeada, ej. un Charizard PSA 10) copiando sus datos, y
las dos tools de creación aceptan precio y stock inicial en la misma acción: un solo botón.

Antes de mostrar el botón, las tools de catálogo llaman a la RPC con `validate_only`, así que un
producto duplicado o una carta importada fallan al tiro y Gemini se lo explica al admin.

Diferencias con los servicios, pensadas para la IA:

- **Precios en dólares** (`price_usd: 8.99`, `max_price_usd: 30`), porque así habla el
  cliente ("bajo 30 dólares"). Los servicios siguen en centavos; la conversión está en
  `src/tools/format.ts`.
- **Las búsquedas traen el stock** (`available`), así el agente no necesita otra llamada
  para descartar lo agotado.
- Los errores de los servicios llegan al modelo como texto ("quantity must be positive",
  "OrdersService is unavailable, try again later") para que pueda reaccionar.

## Agente (`POST /chat`)

> **¿Cómo funciona un agente?** Gemini no puede llamar a nuestros servicios por sí mismo.
> Le mandamos el mensaje junto con la lista de tools (nombre, descripción y parámetros) y
> Gemini responde con texto o con un pedido del tipo *"ejecuta `search_products` con
> `energy_type: Water`"*. Nosotros la ejecutamos, le devolvemos el resultado y repetimos
> hasta que responda solo con texto. Ese ciclo es el **loop del agente**.

El loop está en `src/agent.ts` (clase `Agent`) y usa el SDK oficial de Google
(`@google/genai`) con *function calling*. Ejemplo de un mensaje:

```
Cliente: "cartas de tipo agua bajo 30 dólares"
  → Gemini pide search_products { energy_type: "Water", max_price_usd: 30 }
  → el agente llama a catalog-service e inventory-service por gRPC y le pasa el resultado
  → Gemini responde: "Tengo Blastoise ex (151, Near Mint) a $8.99, quedan 2..."
```

- **Mismas tools que el MCP.** Cada tool de `src/tools/` se pasa a Gemini como
  *function declaration* con el mismo schema, y las tools de admin solo aparecen si el JWT es de admin.
- **Un agente distinto por rol.** El rol sale del JWT y decide dos cosas: qué tools ve
  Gemini (`toolsFor`) y qué prompt de sistema recibe (`systemPromptFor` en `src/agent.ts`).
  - **Cliente:** asistente de compras. Busca cartas, arma mazos, maneja el carrito (agregar,
    cambiar cantidades, vaciar) y compra. El stock solo cambia con las compras o con una
    corrección del staff, así que si pide cambiar stock, precios o datos, le dice que eso lo
    hace el staff.
  - **Admin:** asistente del staff. Revisa el stock bajo, corrige el stock (`set_stock` fija
    el total, no suma), pone y quita precios, edita datos y crea productos. Si pide varios
    cambios, los prepara todos en la misma respuesta (un botón por cambio). También puede
    comprar como un cliente.
- **Rápido y directo.** El prompt le pide actuar sin pedir permiso para lo que el usuario ya
  pidió (el botón "Confirmar" ya protege compras y cambios), elegir la opción obvia cuando
  una búsqueda trae varias, hacer llamadas en paralelo y responder en una a tres frases.
  - El prompt solo cambia cómo se comporta Gemini. La seguridad no depende de él: un
    cliente no puede llamar a `set_stock` aunque convenza al modelo, porque la tool no existe
    para su rol.
- **Compras y cambios con botón.** Si Gemini llama a `checkout` o a una tool de admin que
  escribe, la respuesta trae la acción pendiente en `actions`, y el frontend muestra el botón
  "Confirmar".
- **Conversaciones en memoria.** Cada conversación guarda el historial completo (mensajes y
  llamadas a tools), que se reenvía a Gemini en cada mensaje. Vence tras 1 hora sin uso, solo
  la puede continuar el usuario que la empezó y se pierde si el pod se reinicia.
- **Límites.** Hasta 10 llamadas a Gemini por mensaje y 90 segundos en total.
- **Modelo.** `gemini-3.5-flash-lite` por defecto, porque es el que da más consultas al día
  en el nivel gratuito. Se cambia con `GEMINI_MODEL` (ej. `gemini-3.8-flash`, más capaz
  pero con muchas menos consultas gratis). Los modelos y sus límites cambian seguido: revisar
  <https://ai.google.dev/gemini-api/docs/models> y el panel de AI Studio.
- **Razonamiento.** `GEMINI_THINKING` (`minimal`, `low`, `medium` o `high`) fija cuánto
  piensa antes de responder; vacío usa el valor del modelo. Más bajo es más rápido.
- **Costo.** Gratis con una API key de <https://aistudio.google.com/apikey>, dentro de los
  límites del nivel gratuito. Ojo: cada mensaje puede usar varias consultas (una por vuelta
  del loop), así que el límite diario se consume más rápido que la cantidad de mensajes.
- **Límite alcanzado o key inválida.** El chat responde `503` ("no disponible") y el detalle
  queda en el log del mcp-server, para no mostrarle al cliente un error técnico.
- **Rechazos.** Si Gemini bloquea una respuesta por sus filtros de seguridad, el agente
  responde un mensaje genérico ofreciendo ayuda con la tienda.

Pedido y respuesta:

```bash
curl -X POST http://localhost:4100/chat -H "Authorization: Bearer <token>" \
  -H "Content-Type: application/json" \
  -d '{"message": "agrega la booster box de Obsidian Flames y cómprala"}'
```

```json
{
  "conversationId": "conv_…",
  "reply": "Agregué la Obsidian Flames Booster Box ($149.99). Presiona Confirmar para comprarla.",
  "actions": [{ "actionId": "act_…", "kind": "checkout", "summary": "Buy 1 product(s) for $149.99",
                "details": { "...": "carrito y dirección" }, "expiresAt": "…" }]
}
```

Para seguir la conversación, el siguiente mensaje lleva `"conversationId"`. Errores: `400`
si el mensaje está vacío o pasa los 2000 caracteres, `409` si la conversación todavía está
respondiendo el mensaje anterior, y `503` si falta `GEMINI_API_KEY` o Gemini no responde.

## Seguridad: las tres reglas de la propuesta

1. **La identidad la pone el servidor.** Cada petición trae el JWT del usuario
   (`Authorization: Bearer`) y el MCP lo verifica con `JWT_SECRET`, igual que el BFF. Las
   tools toman el `user_id` de ahí: ninguna tool recibe un `user_id` como parámetro, así que
   el modelo no puede pedir el carrito de otro.
2. **Las tools de admin solo existen para admins.** El servidor MCP se arma en cada
   petición con las tools del rol del token: un cliente ni siquiera ve `set_stock`.
3. **Confirmación en dos pasos.** `checkout` y las tools de admin que escriben **no ejecutan nada**: devuelven
   una *acción pendiente* (`actionId`, resumen, detalle). Solo se ejecuta cuando llega
   `POST /actions/{actionId}/confirm` con el token del mismo usuario. Ese endpoint es REST,
   no es una tool, así que **el modelo no tiene forma de confirmar por sí mismo**: lo
   llamará el BFF cuando el usuario haga clic en "Confirmar".
   - Cada acción se puede confirmar una sola vez y vence a los 10 minutos.
   - Si el carrito cambió entre que se preparó la compra y el clic, la confirmación falla
     (`409`) y hay que prepararla de nuevo: el usuario compra exactamente lo que vio.
   - Las acciones pendientes viven en memoria, así que el MCP corre con **una sola réplica**.

## Endpoints

| Método | Ruta | Para qué |
|---|---|---|
| `POST` | `/chat` | Agente: `{ message, conversationId? }` → `{ conversationId, reply, actions }` |
| `POST` | `/mcp` | Protocolo MCP (Streamable HTTP, sin sesión: un servidor nuevo por petición) |
| `POST` | `/actions/{id}/confirm` | Ejecuta una acción pendiente. Responde `{ kind, result }`: `checkout` con el pedido, `set_stock` con el stock nuevo |
| `POST` | `/actions/{id}/cancel` | La descarta |
| `GET` | `/health` | Para Kubernetes |

Todos menos `/health` necesitan `Authorization: Bearer <JWT>`. `404` si la acción no existe,
venció o es de otro usuario.

## Estructura

```
src/
  main.ts          arranque
  app.ts           Express: /chat, /mcp, /actions, /health y verificación del JWT
  agent.ts         loop del agente con el Tool Runner, prompt de sistema
  conversations.ts historial de cada conversación, en memoria
  mcp.ts           arma el servidor MCP con las tools del rol del usuario
  auth.ts          verificación del JWT
  actions.ts       acciones pendientes (confirmación en dos pasos)
  grpc.ts          clientes gRPC (mismo enfoque que el BFF: .proto leídos al arrancar)
  tools/
    define.ts      forma de una tool: nombre, descripción, schema (zod) y función
    catalog.ts     search_products, get_products, check_stock
    orders.ts      carrito, checkout, pedidos, notificaciones
    admin.ts       stock, precios, edición y creación de productos (solo admin)
    format.ts      centavos → dólares, enums, vista de producto/carrito/pedido
test/              vitest: un cliente MCP real contra un servidor gRPC falso, y el agente
                   contra una API de Gemini falsa con respuestas escritas a mano
```

Cada tool se define una sola vez en `src/tools/`, y la usan tanto el servidor MCP como el
agente (`runTool` valida la entrada con zod y convierte los errores en texto para Gemini).

## Correr en local

Requisitos: Node.js 22 o superior, y los microservicios corriendo.

```bash
make install
make run    # toma JWT_SECRET y GEMINI_API_KEY de ../.env
make test   # no necesita Docker ni API key
```

O con Docker desde la raíz: `docker compose up -d --build mcp-server`.

### Probarlo con un cliente MCP (Gemini CLI, Claude Code…)

Como es un servidor MCP estándar, se puede conectar a cualquier cliente MCP y usar la tienda
conversando, sin pasar por el agente de `/chat` (útil para la presentación). Gemini CLI es
gratis con una cuenta de Google.

1. Saca un token: `mutation { login(email: "...", password: "...") { token } }` en
   <http://localhost:4000/graphql>.
2. Agrega el servidor (HTTP, con el token en el header `Authorization`):

   ```bash
   # Gemini CLI
   gemini mcp add --transport http tcg-store http://localhost:4100/mcp \
     --header "Authorization: Bearer <token>"
   # Claude Code
   claude mcp add --transport http tcg-store http://localhost:4100/mcp \
     --header "Authorization: Bearer <token>"
   ```

   Si tu versión del cliente usa otras opciones, revisa su ayuda (`gemini mcp add --help`):
   lo importante es la URL `http://localhost:4100/mcp` y el header.

3. En el cliente: *"busca cartas de tipo agua bajo 30 dólares y agrega la más barata al
   carrito"*.
4. Para confirmar una compra (mientras no exista el botón del frontend), en GraphiQL del BFF
   con el mismo token: `mutation { confirmAction(actionId: "<actionId>") { order { id status } } }`.
   O directo al MCP:

   ```bash
   curl -X POST http://localhost:4100/actions/<actionId>/confirm -H "Authorization: Bearer <token>"
   ```

El token dura 24 horas; con un token de admin aparecen también las tools de admin.

### Variables de entorno

| Variable | Default | Para qué |
|---|---|---|
| `JWT_SECRET` | (obligatoria) | La misma de users-service y el BFF |
| `GEMINI_API_KEY` | (vacía) | Para el agente. Sin ella `/chat` responde `503` |
| `GEMINI_MODEL` | `gemini-3.5-flash-lite` | Modelo de Gemini del agente |
| `GEMINI_THINKING` | (vacía: la del modelo) | `minimal`, `low`, `medium` o `high`: más alto razona más y tarda más |
| `PORT` | `4100` | |
| `PROTO_DIR` | `../proto` | |
| `GRPC_DEADLINE_MS` | `5000` | Tiempo máximo de cada llamada gRPC |
| `CATALOG_GRPC_TARGET` … `NOTIFICATIONS_GRPC_TARGET` | `localhost:50051` … `50055` | Dirección de cada servicio |

## Dependencias

Usa la **v2** del SDK de MCP (`@modelcontextprotocol/server`), la línea estable actual, y
el SDK oficial de Google (`@google/genai`) para el agente.
`package.json` fija con `overrides` `@hono/node-server` (dependencia interna del adaptador
de Node) en una versión que corrige una vulnerabilidad; se puede quitar al actualizar
`@modelcontextprotocol/node`.
