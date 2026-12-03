# Ayuda — MCP AriadneSpecs

Guía para configurar el MCP AriadneSpecs Oracle en Cursor. Permite a la IA consultar el grafo de FalkorDB **antes** de modificar código legacy, reduciendo alucinaciones y rupturas.

**Entorno:** [ariadne.kreoint.mx](https://ariadne.kreoint.mx)

> **Si eres desarrollador** y quieres el paso a paso (Cursor, Claude Code, revisión de cambios y comentario de impacto en PRs), empieza por la [Guía para desarrolladores](/ayuda/guia). Esta página es la referencia de herramientas y configuración del MCP.

---

## 1. Configuración Rápida: Zero-Config (Recomendada)

En la raíz del proyecto que vas a programar en Cursor, ejecuta un único comando:

```bash
# Caso 1: Desarrollo local en tu máquina (usa http://localhost:3002 por defecto):
ariadne link

# Caso 2: Conectar a tu servidor en producción (Dokploy) con tu Secret MCP:
ariadne link --server https://ariadne.kreoint.mx --token ari_...

# Caso 3: Para desarrolladores sin Ariadne clonado (directo desde GitHub):
npx -y github:kreodevs/ariadne link --server https://ariadne.kreoint.mx --token ari_...
```

### URLs del Servidor según el entorno

| Entorno | Valor de `--server` | Token (`--token`) | ¿Cuándo usarlo? |
|---|---|---|---|
| **Local (Dev)** | `http://localhost:3002` *(Default)* | Opcional | Cuando tienes Ariadne corriendo en tu propia computadora (`pnpm run dev:ingest`). |
| **Dokploy (Prod)** | `https://ariadne.kreoint.mx` | **Obligatorio:** Secret MCP (`ari_...`) | Cuando Ariadne está desplegado en Dokploy / VPS. |

> 🏢 **Fork u organización distinta:** si tu organización usa su propio fork (p. ej. `imjmedia/ariadne`), cambia `kreodevs` por tu organización en el comando `npx github:…`.

> 🔑 **¿Dónde obtengo mi token `ari_...`?**
> Entra a `https://ariadne.kreoint.mx` ➔ clic en tu **Perfil** (arriba a la derecha) ➔ copia tu **Secret MCP**.

> 💡 **Ruta `/mcp` vs Base:**
> - Puedes pasar tanto `https://ariadne.kreoint.mx` como `https://ariadne.kreoint.mx/mcp` a `--server`.
> 
> 🔒 **¿Por qué FalkorDB no está expuesto en Dokploy?**
> Por seguridad, la base de datos de grafos **FalkorDB no está expuesta públicamente a internet**; vive en la red interna de Docker (`falkor-net`). Quien se comunica con FalkorDB es el contenedor **`mcp-ariadne`**. Por eso, Cursor se conecta de forma segura a `https://ariadne.kreoint.mx/mcp` mediante transporte HTTP Streamable (SSE) con autenticación Bearer (`ari_...`), sin necesidad de exponer puertos de base de datos ni túneles SSH.

Este comando:
1. **Configura `.cursor/mcp.json` automáticamente según el destino:**
   - **Remoto (`https://...`):** Configura Cursor con `url: "https://ariadne.kreoint.mx/mcp"` y `headers: { "Authorization": "Bearer ari_..." }`.
   - **Local (`http://localhost...`):** Configura Cursor en modo STDIO conectando a tu instancia local de FalkorDB.
2. **Instala las reglas y skills multi-agente:**
   - **Cursor Rules Nativas (`.cursor/rules/ariadne-governance.mdc`):** Fuerza la ejecución estricta del flujo Two-Gate desde el system prompt de Cursor.
   - **Cursor Skills (`.cursor/skills/ariadnespecs-mcp/SKILL.md`):** Hoja de ruta para la UI de skills de Cursor.
   - **Claude Code (`CLAUDE.md`):** Gobierno en la raíz del proyecto para Claude CLI y Claude Desktop.
   - **Google Antigravity (`.agents/skills/ariadne/SKILL.md`):** Skill nativo con frontmatter YAML.
   - **Universal (`AGENTS.md`):** Instrucciones canónicas universales para cualquier otro agente.
3. Activa automáticamente el **Live Watcher en segundo plano** dentro del MCP, con Write-Ahead Log (WAL) para trabajar sin conexión en modo avión o tolerar reinicios del servidor.
4. Instala el **hook git `post-commit`** del proyecto: tras cada commit envía al grafo los archivos del commit (altas, cambios, renombres y borrados), útil cuando commitea un agente o se hace desde terminal. Es **idempotente** (volver a ejecutar `ariadne link` no duplica nada ni toca hooks ajenos como Husky) y no bloquea el commit si el ingest no responde. Variables: `INGEST_URL`, `ARIADNE_HOOK_DISABLE=1`. Ver [`scripts/git-hooks/README.md`](../../scripts/git-hooks/README.md).

> **Qué sincroniza qué:** el Live Watcher cubre los **guardados** de archivos; el hook `post-commit` cubre los **commits**; el [webhook de push](bitbucket_webhook.md) cubre lo que se **sube** al remoto. Se complementan: puedes verificar con `get_sync_status` que el grafo no esté `stale`.

---

## 2. Configuración Manual por URL (Cursor Remoto)

Si prefieres conectar Cursor directamente por URL HTTP a Dokploy:

En Cursor: **Settings** → **MCP** → editar `~/.cursor/mcp.json`:

<a id="mcp-http-allow-unauth"></a>

**Sin cabecera `Authorization`** — solo si el proceso MCP tiene **`MCP_HTTP_ALLOW_UNAUTHENTICATED=1`** (típico en **desarrollo local**, p. ej. `docker-compose.dev.yml`). **No** hagas esto en producción ni en un host expuesto: sin esa variable, `/mcp` devolverá **401** hasta que Cursor envíe Bearer (Secret MCP o JWT).

```json
{
 "mcpServers": {
 "ariadnespecs": {
 "url": "https://ariadne.kreoint.mx/mcp"
 }
 }
}
```

**Con Bearer (producción recomendada)** — cada usuario usa su **Secret MCP** (`ari_*` en Perfil) o un **JWT de sesión** válido; el proceso MCP lo valida (ingest) y lo reenvía al API Nest:

```json
{
 "mcpServers": {
 "ariadnespecs": {
 "url": "https://ariadne.kreoint.mx/mcp",
 "headers": {
 "Authorization": "Bearer <Secret MCP `ari_…` de Perfil o JWT de sesión>"
 }
 }
 }
}
```

El valor es el **Secret MCP** de tu cuenta (Perfil) o el mismo **JWT** que obtienes tras iniciar sesión en la web — no uses variables `ARIADNE_API_BEARER` / `ARIADNE_API_JWT` en `.env` para esto. Alternativa de cabecera: `"X-M2M-Token": "<mismo valor>"`.

Reiniciar Cursor. Listo.

> En Dokploy, asegura que la ruta `/mcp` apunte al contenedor `mcp-ariadne` (puerto **8080**).

---

## 2.1 Otras opciones

| Caso | Config |
|------|--------|
| **Desarrollo local** (Ariadne en tu máquina) | Arrancar MCP: `PORT=8080 node services/mcp-ariadne/dist/index.js` con env FALKORDB_HOST, INGEST_URL. Luego `url`: `http://localhost:8080/mcp`. Omitir `headers`/`Authorization` en `mcp.json` solo si el proceso MCP tiene **`MCP_HTTP_ALLOW_UNAUTHENTICATED=1`** (típico compose dev): [motivo y riesgos §1](#mcp-http-allow-unauth). |
| **Producción + túnel SSH** | Igual que local, pero `INGEST_URL=https://ariadne.kreoint.mx` y crear túnel: `ssh -L 6379:127.0.0.1:6379 user@servidor` |

---

## 3. Herramientas (lista principal)

| Herramienta | Uso |
|-------------|-----|
| `list_known_projects` | Mapear IDs a nombres (ejecutar al inicio) |
| `init_project` | Resuelve el proyecto de un repo por su remoto git y devuelve el contenido de `.ariadne-project` (solo lectura; la IA crea el archivo) |
| `validate_before_edit` | **Obligatorio** antes de editar: impacto + contrato en un solo llamado |
| `sync_local_file` | Sincronización delta local instantánea desde el buffer/disco hacia FalkorDB (<50ms) |
| `detect_changes` | Análisis de blast radius pre-commit (símbolos afectados y nivel de riesgo) |
| `review_diff` | Revisión profunda con IA de un diff o URL de PR (GitHub): hallazgos por severidad y confianza. Ver la [Guía para desarrolladores](/ayuda/guia) |
| `semantic_search` | Búsqueda híbrida con Ego-Graphs topológicos a 1 salto y expansión léxica ES ↔ EN |
| `get_component_graph` | Árbol de dependencias de un componente |
| `get_legacy_impact` | Ver qué se rompe si modificas un nodo |
| `get_contract_specs` | Props reales de un componente |
| `get_functions_in_file` | Funciones y componentes que contiene un archivo |
| `get_import_graph` | Grafo de imports de un archivo (qué importa/exporta) |
| `get_file_content` | Contenido de un archivo (Bitbucket/GitHub, requiere INGEST_URL) |
| `get_project_analysis` | Deuda técnica, duplicados, reingeniería, código muerto, **seguridad** (heurística). Multi-root: `currentFilePath` ayuda a resolver el repo vía ingest |
| `ask_codebase` | Preguntas en NL sobre el código. Opcional **`scope`**, **`twoPhase`**, **`responseMode`** (`default` \| `evidence_first` \| `raw_evidence`), **`deterministicRetriever`** (solo con `raw_evidence`). Ver **§3.1** (paridad con modos del chat en `/repos/:id/chat`). |
| `get_definitions` | Origen exacto de clase/función (archivo, líneas) |
| `get_references` | Todos los lugares donde se usa un símbolo |
| `get_implementation_details` | Firma, tipos, props, endpoints de un símbolo |
| `trace_reachability` | Funciones/componentes nunca llamados desde puntos de entrada |
| `check_export_usage` | Exports sin importaciones activas |
| `get_affected_scopes` | Qué nodos y archivos se verían afectados por una modificación |
| `check_breaking_changes` | Alerta si se eliminan params usados en N sitios |
| `find_similar_implementations` | Búsqueda semántica antes de escribir código nuevo |
| `get_project_standards` | Prettier, ESLint, tsconfig para seguir estándares |
| `get_file_context` | Contenido + imports + exports (paso 2: search → get_file_context → validate) |
| `get_modification_plan` | Plan quirúrgico (`filesToModify` + `questionsToRefine`); multi-root: `projectId` = `roots[].id` del repo objetivo. Opcional **`scope`** (filtra la lista de archivos). |

**Ingest (operación):** `CHAT_TELEMETRY_LOG=1` añade en logs `pathGroundingRatio` y citas vs retrieval. `CHAT_TWO_PHASE=0|false|off` desactiva el bloque JSON estructurado en el sintetizador.

### 3.1 Modos del chat por repo (UI) y `ask_codebase` (MCP)

La UI **Pregunta sobre el código** en **`/repos/:id/chat`** tiene tres modos (misma semántica que en docs técnicas como *The Forge* / legacy coordinator). En MCP activan el mismo pipeline pasando `responseMode` (y opcionalmente `deterministicRetriever`):

| Modo UI | `responseMode` en MCP | Notas |
|---------|----------------------|--------|
| **Chat normal** | **`default`** | Prosa + ReAct en retrieve + sintetizador. **En MCP debes enviarlo explícito**: si omites `responseMode`, el servidor MCP usa por defecto `raw_evidence` + `deterministicRetriever: true` (evidencia barata), **no** “chat normal”. |
| **MDD / SDD** | **`evidence_first`** | Respuesta JSON MDD (7 claves); LegacyCoordinator / consumo en cliente. |
| **Evidencia bruta** | **`raw_evidence`** + **`deterministicRetriever": true`** | Sin LLM en la fase de retrieve (secuencia fija); el cliente o otro LLM sintetiza a partir del JSON en `answer`. Coincide con el default del MCP cuando no pasas `responseMode`. |

Ejemplo **chat normal** desde MCP:

```json
{
 "projectId": "uuid-de-list_known_projects",
 "question": "¿Qué componentes usan useState?",
 "responseMode": "default"
}
```

Ejemplo **MDD**:

```json
{
 "projectId": "uuid-de-list_known_projects",
 "question": "Resume contratos API y entidades de datos",
 "responseMode": "evidence_first"
}
```

Especificación larga: [mcp_server_specs.md](mcp_server_specs.md) → sección **Tool: `ask_codebase`**.

---

## 4. Fijar el projectId (evitar errores)

Para que la IA siempre use el proyecto correcto y no inyecte IDs equivocados:

**Crear `.ariadne-project` en la raíz del proyecto fuente** — el repo que Ariadne tiene indexado y que abres en Cursor (ej. `oohbp2`, `ariadne-ai-scout`). *No* en el repo de Ariadne (la UI de ariadne.kreoint.mx).

```
oohbp2/ ← abre este repo en Cursor
├── .ariadne-project ← aquí, en la raíz
├── src/
├── package.json
└── ...
```

Contenido de `.ariadne-project`:

```json
{
 "projectId": "uuid-del-proyecto"
}
```

**Forma rápida:** `ariadne link` lo crea solo si el remoto git coincide con un repo indexado, o pídele a la IA *"Inicializa Ariadne en este repo"* → usa **`init_project`** con `git remote get-url origin`, devuelve el contenido exacto y la IA crea el archivo (si hay varias coincidencias o el propietario difiere —fork—, pregunta antes de escribirlo).

**Cómo obtener el `projectId` a mano:** Pide *"Lista los proyectos indexados"* → la IA llama `list_known_projects` y te muestra el mapeo. Copia el `id` del proyecto que corresponda (por nombre o ruta). Para **`get_modification_plan`** con **multi-root**, copia el **`roots[].id` del repositorio objetivo** (p. ej. frontend): el ingest acepta ese UUID en `POST /projects/:id/modification-plan` y ancla el plan a ese repo; si solo pasas el `id` del proyecto Ariadne, el servicio puede usar el primer repo asociado.

**Ventaja:** Una vez creado, la IA lo lee y usa ese `projectId` en todas las herramientas. No depende de inferencia ni se pierde entre conversaciones. Puedes commitearlo para que todo el equipo use el mismo proyecto.

> Si no existe `.ariadne-project`, la IA puede llamar a `init_project`; como último recurso inferirá el proyecto por `currentFilePath` (archivo abierto), lo cual puede fallar si cambias de contexto.

**Opcional — Skill Cursor (recomendado):** Copia la skill AriadneSpecs a tu usuario para que aplique en cualquier proyecto:
```bash
cp -r .cursor/skills/ariadnespecs-mcp ~/.cursor/skills/
```
La skill encapsula el protocolo completo y se activa cuando usas el MCP. Alternativa: reglas `.mdc` en `.cursor/rules/` del repo.

---

## 5. Protocolo (AGENTS.md)

1. `list_known_projects` al inicio.
2. Si existe `.ariadne-project`, usar su `projectId` en todas las llamadas al MCP.
3. Antes de editar: `validate_before_edit` con el nombre del nodo.
4. Usar las props/contratos que devuelve el grafo. No inventar.

---

## 6. Ejemplos de uso (prompts para Cursor)

Ejemplos de qué pedirle a la IA en el chat para que use las herramientas del MCP:

### Core

| Prompt | Herramienta |
|--------|-------------|
| *Lista los proyectos indexados* | `list_known_projects` |
| *Voy a modificar el componente `Header`, ¿qué impacto tiene?* | `validate_before_edit` + `get_legacy_impact` |
| *Valida antes de editar la función `calculateTotals`* | `validate_before_edit` |
| *Muéstrame el contrato del componente `ButtonGroupSelection`* | `get_contract_specs` |
| *Haz un diagnóstico de `usePauta.tsx`* / *Analiza el componente `Board`* | `get_component_graph` + `get_legacy_impact` + `get_definitions` + `get_references` (usar MCP, no solo Read/Grep) |
| *¿Qué componentes usa `Board` y de qué depende?* | `get_component_graph` |
| *¿Qué funciones y componentes contiene el archivo `src/utils/format.ts`?* | `get_functions_in_file` |
| *¿Qué importa y exporta el archivo `Dashboard.tsx`?* | `get_import_graph` |
| *Muéstrame el contenido del archivo `api/cotizaciones.ts`* | `get_file_content` |
| *Busca en el código algo relacionado con "validación de precios"* | `semantic_search` |
| *Haz un diagnóstico de deuda técnica del proyecto* | `get_project_analysis` (modo `diagnostico`) |
| *Auditoría de secretos / higiene en el código indexado* | `get_project_analysis` (modo `seguridad`) |
| *Explícame cómo funciona el proceso de exportación a Excel en este repo* | `ask_codebase` |

### Refactorización segura

| Prompt | Herramienta |
|--------|-------------|
| *¿Dónde está definido el componente `DataTable`?* | `get_definitions` |
| *Encuentra todos los usos de la función `formatCurrency`* | `get_references` |
| *¿Qué firma, props y endpoints tiene la función `createQuote`?* | `get_implementation_details` |

### Código muerto

| Prompt | Herramienta |
|--------|-------------|
| *¿Qué funciones del proyecto nunca se llaman desde rutas o index?* | `trace_reachability` |
| *Identifica exports que no tienen importaciones en el monorepo* | `check_export_usage` |

### Análisis de impacto

| Prompt | Herramienta |
|--------|-------------|
| *Si modifico `UserForm`, ¿qué archivos y funciones se verían afectados?* | `get_affected_scopes` |
| *Voy a eliminar el parámetro `options` de `fetchData`. ¿Rompe algo?* | `check_breaking_changes` |

### Código sin duplicación

| Prompt | Herramienta |
|--------|-------------|
| *¿Existe ya código similar a "validación de email" en el proyecto?* | `find_similar_implementations` |
| *¿Qué config de Prettier y ESLint usa este proyecto?* | `get_project_standards` |

### Workflow

| Prompt | Herramienta |
|--------|-------------|
| *Dame el contexto completo del archivo `QuoteSummary.tsx`: contenido, imports y exports* | `get_file_context` |

---

**Antes de editar:** Pregunta primero *"¿Qué impacto tiene cambiar el componente X?"* o *"Valida antes de editar el componente X"*. La IA usará `validate_before_edit` y te dirá el contrato real.

**Fijar proyecto:** *"Crea .ariadne-project con el projectId del proyecto [nombre]"* — la IA listará proyectos, elegirá el correcto y creará el archivo.

**Si la IA no usa el MCP:** Sé más explícito. Ej.: *"Usa la herramienta get_project_analysis del MCP para hacer un diagnóstico de deuda técnica del proyecto oohbp2"* — fuerza el uso de la herramienta correcta.

---

## 7. Troubleshooting

| Síntoma | Solución |
|---------|----------|
| `Unexpected token '<', "<!doctype "... is not valid JSON` | **Rutas no enrutadas al MCP.** Cursor pide `/mcp` y `/.well-known/oauth-*`; si van al frontend, recibe HTML. En Dokploy: añadir rutas path **`/mcp`** y **`/.well-known`** → servicio `mcp-ariadne` puerto `8080`. Verificar: `curl -s https://ariadne.kreoint.mx/.well-known/oauth-authorization-server` → JSON, no HTML. |
| "Connection refused" | Verificar que ariadne.kreoint.mx/mcp responda; revisar ruta en Dokploy |
| 401 Unauthorized / "Token no proporcionado" | En producción falta `Authorization: Bearer` válido (Secret MCP `ari_…` de Perfil o JWT de sesión) en `mcp.json` → `headers`. En dev, el compose puede tener `MCP_HTTP_ALLOW_UNAUTHENTICATED`; no lo uses expuesto a Internet. |
| "Nodo X no encontrado" | Reindexar: resync del repo desde la UI |
| Herramientas no aparecen | Reiniciar Cursor tras cambiar mcp.json |
| `projectId` desconocido | Ejecutar `list_known_projects` al inicio (o pedir *"Lista los proyectos indexados"*) |
| "Server already initialized" (en logs de Cursor) | **Resuelto:** el MCP usa modo stateless desde v1.0 (un Server+Transport por request). Si persiste, actualiza el MCP a la última versión y reinicia Cursor. |

---

[Skill AriadneSpecs](/ayuda/skills) · [Manual de uso](/ayuda/manual)
