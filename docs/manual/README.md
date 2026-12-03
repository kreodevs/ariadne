# Manual de uso y validación — Ariadne / AriadneSpecs

Este manual describe cómo poner en marcha, usar y validar el monorepo Ariadne (AriadneSpecs): ingesta de repositorios, API de grafo, orquestador, servidor MCP y frontend de administración.

> **¿Eres desarrollador y solo quieres usar Ariadne?** Empieza por la [Guía para desarrolladores](GUIA_DESARROLLADORES.md): conexión con Cursor/Claude, revisión de cambios y comentario de impacto en PRs.

> **Configuración detallada:** Para variables de entorno, credenciales (Bitbucket/GitHub), webhook, MCP y troubleshooting, ver [CONFIGURACION_Y_USO.md](CONFIGURACION_Y_USO.md).

## 1. Introducción y arquitectura mínima

**Ariadne / AriadneSpecs** mantiene un grafo de conocimiento del código (FalkorDB) a partir de análisis estático (Tree-sitter): dependencias entre archivos, componentes, props, hooks y llamadas entre funciones. La ingesta se hace desde repositorios remotos (Bitbucket/GitHub) con full sync y webhooks; credenciales en BD (cifradas) o variables de entorno; la API y el servidor MCP exponen impacto, contratos y contexto para la IA; el orquestador ejecuta flujos de validación (SDD) para refactors.

| Componente | Función |
|------------|--------|
| **Ingest** | Registro de repos, credenciales cifradas en BD, full sync (cola Redis), webhook Bitbucket, índice shadow. NestJS + TypeORM + PostgreSQL + FalkorDB + Redis. |
| **API** | REST OpenAPI: `/graph/*` (Falkor); **proxy** a ingest para `/api/projects`, `/api/repositories`, `/api/credentials`, `/api/domains`, … (prefijo `/api` → ingest). NestJS + FalkorDB + Redis (caché). |
| **Orchestrator** | Flujos LangGraph: refactor por `nodeId`, validación con props propuestas, pipeline completo (shadow + compare). NestJS. |
| **MCP AriadneSpecs** | Servidor MCP por Streamable HTTP (puerto 8080): herramientas de grafo para la IA (get_component_graph, get_legacy_impact, etc.). |
| **Frontend** | UI: dashboard, **dominios** (CRUD), proyectos, detalle de proyecto (**Arquitectura**: dominio, whitelist, dominio y whitelist), repos, cola de sync (`/jobs`), credenciales, **Chat**, **resync**, explorador de grafo, ayuda. React + Vite. |
| **Cartographer** | Legacy: vigilancia de directorio local y `POST /shadow`; el ingest asume full sync + webhook. |

Diagrama y detalle en [architecture.md](../notebooklm/architecture.md).

## 2. Requisitos

- **Node.js** >= 20 (todos los servicios).
- **Docker** (y opcionalmente **Colima** en macOS para los scripts de la raíz).
- Servicios de datos: **FalkorDB** (puerto 6379), **PostgreSQL** (5432), **Redis** (6379). En Docker Compose ya están definidos en [docker-compose.yml](../../docker-compose.yml).

## 3. Puesta en marcha

### Con Docker (recomendado)

Desde la raíz del repo:

```bash
npm run docker:up
```

Esto ejecuta [scripts/ensure-docker.js](../../scripts/ensure-docker.js): arranca Colima (si aplica) y luego `docker-compose up -d --build`. Para omitir el chequeo de Colima: `SKIP_ENSURE_DOCKER=1 npm run docker:up` (o levantar tú mismo los contenedores).

Para bajar el stack y Colima:

```bash
npm run docker:down
```

Usa [scripts/colima-stop.js](../../scripts/colima-stop.js) (`docker-compose down` + `colima stop`).

**Puertos expuestos (host):**

| Servicio | Puerto |
|----------|--------|
| API | 3000 |
| Ingest | 3002 |
| Orchestrator | 3001 |
| Frontend | 5173 |
| FalkorDB | 6379 |
| Postgres | 5432 |
| Redis | 6380 |

### Sin Docker (local)

Levantar FalkorDB, PostgreSQL y Redis por tu cuenta (binarios o contenedores sueltos). Luego, en cada carpeta de servicio, usar las variables de entorno necesarias y:

- **Ingest:** `cd services/ingest && npm run build && npm run start` (o `nest start --watch` en dev).
- **API:** `cd services/api && npm run dev` (o `npm run start`).
- **Orchestrator:** `cd services/orchestrator && npm run start` (o `nest start --watch`).
- **MCP:** `cd services/mcp-ariadne && npm run build && PORT=8080 node dist/index.js` (Streamable HTTP).
- **Frontend:** `cd frontend && npm run dev`.

#### Variables de entorno por servicio

- **Ingest:** `PORT` (3002), `PGHOST`, `PGPORT`, `PGUSER`, `PGPASSWORD`, `PGDATABASE`, `FALKORDB_HOST`, `FALKORDB_PORT`, `REDIS_URL` (cola sync). Opcional: `CREDENTIALS_ENCRYPTION_KEY` (si usas credenciales en BD), `BITBUCKET_*`, `GITHUB_TOKEN` (fallback).
- **API:** `PORT` (3000), `FALKORDB_HOST`, `FALKORDB_PORT`, `REDIS_URL`. Opcional: `INGEST_URL`, `CARTOGRAPHER_URL` para el proxy de shadow (default ingest, fallback cartographer).
- **Orchestrator:** `PORT` (3001), `FALKORSPEC_API_URL` (default `http://api:3000` en Docker).
- **MCP:** `FALKORDB_HOST`, `FALKORDB_PORT`.
- **Frontend:** `VITE_API_URL` — suele apuntar a la **API** (`http://localhost:3000`) para usar el prefijo `/api` unificado; también puede apuntar al ingest directo (`:3002`) si llamas rutas sin proxy.

## 4. Uso por componente

### Ingest (puerto 3002)

- **Registrar repositorio:** `POST /repositories` 
 Body: `{ "provider": "bitbucket"|"github", "projectKey": "<workspace|owner>", "repoSlug": "<repo>", "defaultBranch": "main", "credentialsRef": "<uuid>" }` (opcional).
- **Contenido de archivo:** `GET /repositories/:id/file?path=src/App.tsx&ref=main` — devuelve `{ content }` desde Bitbucket/GitHub.
- **Embedding para RAG:** `GET /embed?text=` — devuelve `{ embedding }` (requiere EMBEDDING_PROVIDER + OPENAI_API_KEY o GOOGLE_API_KEY).
- **Indexar embeddings:** `POST /repositories/:id/embed-index` — vectoriza **Function**, **Component**, **Document** (chunks legado), **StorybookDoc** y **MarkdownDoc** (FalkorDB 4.0+). Si cambias de proveedor (OpenAI ↔ Google), reejecuta este endpoint: las dimensiones son distintas (1536 vs 768).
- **Credenciales:** `GET /credentials`, `POST /credentials`, `DELETE /credentials/:id`. Tokens cifrados en BD.
- **Listar:** `GET /repositories`.
- **Detalle:** `GET /repositories/:id`.
- **Actualizar repo / alcance del índice:** `PATCH /repositories/:id` — además de branch y credencial: **`indexIncludeRules`**. `null` = indexar todo el repo (filtro `sync-path-filter`). Objeto `{ entries: [{ kind: 'path_prefix'|'file', path }] }` = restringir (siempre entran `package.json` y `*.json|js|ts|jsx|tsx` en raíz; prefijos = subárbol indexable; `file` = ruta exacta). UI `/repos/:id/edit`. Tras cambiar, **resync**. Ver [MONOREPO_Y_LIMITACIONES_INDEXADO.md](../notebooklm/MONOREPO_Y_LIMITACIONES_INDEXADO.md).
- **Jobs de sync:** `GET /repositories/:id/jobs`.
- **Full sync:** `POST /repositories/:id/sync` → `{ jobId, queued: true }`. El job se procesa en cola Redis; el grafo se actualiza en FalkorDB al completar.
- **Re-sincronizar todo:** `POST /repositories/:id/resync` → borra el grafo e índice del proyecto y encola un sync completo. Útil para empezar de cero.

Tras cada sync (normal o resync), se ejecuta automáticamente el indexado de embeddings si EMBEDDING_PROVIDER está configurado; si no, se omite sin error.

**Chat y análisis:** `POST /repositories/:id/chat` con `{ message, history?, scope?, twoPhase?, responseMode? }` — preguntas NL → Cypher → FalkorDB. **`POST /repositories/:id/analyze`** (`:id` = repo): `{ mode: 'diagnostico'|'duplicados'|'reingenieria'|'codigo_muerto'|'seguridad' }`. **`POST /projects/:id/analyze`:** mismos modos de código; en proyecto con **varios repos**, añadir `idePath` y/o `repositoryId` (`roots[].id`); o `mode: 'agents'|'skill'` para informes AGENTS/SKILL. Requiere `OPENAI_API_KEY`.
**Métricas y anti-patrones:** El parser calcula complejidad ciclomática (McCabe), LOC, anidamiento (nestingDepth) y acoplamiento. El diagnóstico detecta: código spaguetti (nesting>4), God functions (acoplamiento>8), alto fan-in (shotgun surgery), imports circulares, componentes sobrecargados.
- **Webhook Bitbucket:** `POST /webhooks/bitbucket`. Evento esperado: `repo:push`. Secret desde credencial en BD (kind=webhook_secret) o `BITBUCKET_WEBHOOK_SECRET`. Ver [bitbucket_webhook.md](../notebooklm/bitbucket_webhook.md).
- **Shadow (índice en grafo shadow):** `POST /shadow` con body `{ "files": [ { "path": "ruta/archivo.ts", "content": "código..." } ] }`.
- **Dominios (gobierno):** `GET|POST|PATCH|DELETE /domains` y `GET /domains/:id`. Depende de migración `DomainGovernance*`.
- **Proyecto → arquitectura:** `GET /projects/:id/graph-routing` — `cypherShardContexts` para MCP/chat multi-grafo.
- **Whitelist dominios:** `GET|POST|DELETE /projects/:id/domain-dependencies` — dependencias del proyecto hacia otros dominios (`connection_type`, `description`).

### API (puerto 3000)

- **Proxy ingest:** Rutas bajo `/api/projects`, `/api/domains`, `/api/repositories`, … se reenvían al servicio ingest (ver `services/api/src/main.ts`). El frontend puede usar solo `http://localhost:3000/api/...` con OTP si aplica.
- **Impacto:** `GET /graph/impact/:nodeId` — dependientes del nodo (quién lo llama o lo renderiza).
- **Componente:** `GET /graph/component/:name?depth=2` — dependencias del componente hasta `depth` (1–10).
- **Contrato:** `GET /graph/contract/:componentName` — props del componente (HAS_PROP).
- **Compare:** `GET /graph/compare/:componentName` — comparación props grafo principal vs shadow (tras indexar código propuesto).
- **Manual:** `GET /graph/manual?projectId=` — genera markdown con proyectos, componentes, descripciones (JSDoc) y props.
- **Shadow (proxy):** `POST /graph/shadow` con body `{ "files": [ { "path", "content" } ] }` — reenvía al ingest o cartographer.
- **Health:** `GET /health` → `{ "status": "ok" }`.

### Orchestrator (puerto 3001)

- **Flujo refactor por nodeId:** `GET /workflow/refactor/:nodeId` — ejecuta impacto + contratos + comparación de props; devuelve estado (approved, impactDependents, contractProps, etc.).
- **Validar con props propuestas:** `POST /workflow/refactor/validate` con body `{ "nodeId": "...", "proposedProps": [ { "name": "...", "required": true } ] }`.
- **Pipeline completo (shadow + compare):** `POST /workflow/refactor/full` con body `{ "nodeId", "filePath?", "currentCode?", "proposedProps?", "proposedCode?" }`.

### MCP AriadneSpecs

Servidor por **Streamable HTTP** (puerto 8080 en el contenedor, path `/mcp`). **Compose dev** expone **`127.0.0.1:9888`** → `8080` para no chocar con otros servicios en `:8080`. En Cursor: `url`: `http://127.0.0.1:9888/mcp`. En el host sin Docker: `PORT=8080 node dist/index.js` (tras `npm run build`) y `http://localhost:8080/mcp`.

Herramientas expuestas (43), agrupadas por propósito. Detalle de parámetros en [mcp_server_specs.md](../notebooklm/mcp_server_specs.md); guía de uso para desarrolladores en [GUIA_DESARROLLADORES.md](GUIA_DESARROLLADORES.md).

| Grupo | Herramientas |
|-------|--------------|
| **Descubrimiento** | `list_known_projects` (ejecutar al inicio), `init_project` (proyecto por remoto git → contenido de `.ariadne-project`), `semantic_search`, `find_similar_implementations`, `ask_codebase`, `query_graph` (Cypher de solo lectura) |
| **Lectura de código** | `get_file_content`, `get_file_context`, `get_definitions`, `get_references`, `get_implementation_details`, `get_functions_in_file`, `get_import_graph` |
| **Arquitectura y contratos** | `get_component_graph`, `get_legacy_impact`, `get_contract_specs`, `generate_navigation_map`, `extract_design_tokens`, `get_c4_model`, `generate_c4_diagram`, `diff_c4_model` |
| **Impacto (antes de editar)** | `validate_before_edit` (**obligatoria**), `get_affected_scopes`, `check_breaking_changes` |
| **Salud del código** | `trace_reachability`, `check_export_usage`, `get_debt_report`, `find_duplicates`, `get_project_analysis` (`diagnostico`, `duplicados`, `reingenieria`, `codigo_muerto`, `seguridad`) |
| **Planeación y revisión** | `get_modification_plan` (Gate 1), `validate_change_plan` (Gate 2), `validate_tasks_json`, `detect_changes` (impacto pre-commit: `staged`/`unstaged`/`all`), `review_diff` (revisión profunda de un diff o PR de GitHub), `get_sync_status`, `get_project_standards`; `analyze_local_changes` es un **alias deprecado** de `detect_changes` |
| **Sincronización** | `sync_local_file` (delta local en tiempo real) |
| **Documentación y exportación** | `generate_legacy_documentation`, `generate_merged_project_mdd`, `export_brownfield_parity_pack`, `export_brownfield_project_parity_pack`, `generate_scaffold_from_mdd` |

### Frontend

En `frontend/`: `npm run dev` (puerto 5173 por defecto). `VITE_API_URL` recomendado: **API** `http://localhost:3000` (rutas `/api/...` proxificadas al ingest) o ingest directo `:3002` según despliegue.

- **Rutas:** `/` redirige a **`/dashboard`**; `/projects` listado de proyectos; `/domains` dominios; `/projects/:id` detalle (General + **Arquitectura**); `/projects/:id/chat` chat multi-repo; `/repos` lista de repos; `/jobs` cola de sync; `/repos/new` alta; `/repos/:id` detalle, Sync, Resync; `/repos/:id/chat` chat por repo; `/graph-explorer` componentes; `/credentials` credenciales; `/ayuda` ayuda MCP/manual.
- **Build:** `npm run build`; **preview:** `npm run preview` para servir `dist/` localmente.

## 5. Validación

### Tests automáticos

- **API:** En `services/api`: `npm run test` (Vitest). Incluye smoke de rutas graph ([services/api/src/routes/graph.test.ts](../../services/api/src/routes/graph.test.ts)).
- **Orchestrator:** En `services/orchestrator`: `npm run test` (Vitest). Tests de [WorkflowService](../../services/orchestrator/src/workflow/workflow.service.spec.ts) con mocks de `fetch` (impacto, contratos, approved/not approved).

**E2E (Playwright):** en `frontend/`, tras `pnpm exec playwright install chromium`, `pnpm run test:e2e` (smoke con `VITE_E2E_AUTH_BYPASS=true`; ver [TESTING.md](../notebooklm/TESTING.md)). La validación de flujos largos contra API real sigue siendo manual si no hay escenarios dedicados.

### Comprobación rápida tras Docker

1. **Health API:** `curl http://localhost:3000/health` → `{"status":"ok"}`.
2. **Ingest:** Crear un repo desde el frontend (`/repos/new`) o con `curl -X POST http://localhost:3002/repositories -H "Content-Type: application/json" -d '{"provider":"bitbucket","projectKey":"TU_WORKSPACE","repoSlug":"tu-repo","defaultBranch":"main"}'`.
3. **Sync:** Desde la UI en `/repos/:id` pulsar Sync o `POST http://localhost:3002/repositories/:id/sync`.
4. **Grafo:** Si hay datos indexados, probar `GET http://localhost:3000/graph/impact/AlgunComponente` o `GET http://localhost:3000/graph/component/AlgunComponente`.
5. **MCP:** Configurar el servidor MCP en el IDE y llamar a una herramienta (p. ej. `get_legacy_impact` con un `nodeName` existente en el grafo).

## 6. Referencias

- [CONFIGURACION_Y_USO.md](CONFIGURACION_Y_USO.md) — Configuración detallada, credenciales, troubleshooting (tabla de rutas frontend §2.6).
- [docs/README.md](../README.md) — Índice de documentación.
- [architecture.md](../notebooklm/architecture.md) — Stack y flujos del sistema.
- [TESTING.md](../notebooklm/TESTING.md) — Vitest, Playwright, CI.
- [bitbucket_webhook.md](../notebooklm/bitbucket_webhook.md) — Configuración del webhook Bitbucket.
- [db_schema.md](../notebooklm/db_schema.md) — Grafo FalkorDB (nodos, relaciones) y tablas PostgreSQL.
- [indexing_engine.md](../notebooklm/indexing_engine.md) — Pipeline de indexación y fuentes.
