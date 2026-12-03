/**
 * @fileoverview **Catálogo JSDoc** de las herramientas MCP del servidor **AriadneSpecs Oracle** (`index.ts`).
 * Paridad: mismos `name` que el array devuelto por `ListToolsRequestSchema`. Las descripciones de producto
 * para el cliente MCP siguen en `description` de cada tool; aquí se documenta **contrato técnico** para
 * colaboradores (dependencias HTTP, grafo, multi-root).
 *
 * @packageDocumentation
 * @module mcp-tools.doc
 * @copyright 2026 Jorge Correa
 * @license Apache-2.0
 *
 * ## Entorno y autenticación
 *
 * - **INGEST_URL** (o `ARIADNESPEC_INGEST_URL`): chat, análisis, archivos, `list_known_projects` vía REST.
 * - **ARIADNE_API_URL** + el mismo Bearer que el cliente MCP envía a `/mcp` (**Secret MCP** `ari_…` desde Perfil o JWT de sesión): rutas `GET /api/graph/*` (paridad UI). Sin variables de Bearer en `.env` para estos tokens.
 * - **FalkorDB**: fallback cuando no hay API/ingest; sharding vía `ariadne-common`.
 * - **`.ariadne-project`**: el IDE debe leer `projectId` y pasarlo donde aplique (ver `MCP_INSTRUCTIONS` en `index.ts`).
 *
 * ## Herramientas (nombre MCP → rol técnico)
 *
 * | Tool | Rol |
 * |------|-----|
 * | `list_known_projects` | Descubre `id` de proyecto y `roots[].id` de repo (multi-root). Origen: ingest o grafo. |
 * | `get_component_graph` | Subgrafo de componente (RENDERS, IMPORTS, hooks). Preferencia API Nest; fallback Falkor. |
 * | `get_legacy_impact` | Impacto inverso (quién llama/renderiza). API `GET /api/graph/impact` o Falkor. |
 * | `get_contract_specs` | Props y firmas desde scanner (contrato SDD). |
 * | `get_functions_in_file` | Nodos Function/Component por ruta de archivo (`CONTAINS`). |
 * | `get_import_graph` | Aristas IMPORTS alrededor de un archivo. |
 * | `get_file_content` | Lectura de archivo vía ingest (`/repositories/:id/file` o proyecto). |
 * | `validate_before_edit` | Precondición SDD: impacto + contrato antes de editar nodo. |
 * | `semantic_search` | Búsqueda híbrida vector+keyword; `projectId` puede ser repo o proyecto. |
 * | `get_project_analysis` | POST análisis ingest (`diagnostico`, `duplicados`, `reingenieria`, `codigo_muerto`, `seguridad`). |
 * | `generate_legacy_documentation` | MDD determinista de **un repo** o scope acotado. No sustituye merge multi-root Forge. |
 * | `generate_merged_project_mdd` | MDD fusionado de todos los `roots[]` + `multi_root`. `projectId` = UUID proyecto. |
 * | `export_brownfield_parity_pack` | Parity pack mono-repo (`repositoryId`) o legacy `mergeProject:true`. |
 * | `export_brownfield_project_parity_pack` | **Import Forge multi-root:** parity pack fusionado. `projectId` = UUID proyecto. |
 * | `ask_codebase` | Pregunta NL (Q&A); **no** doc. legacy de partida — usar tools brownfield arriba. |
 * | `get_modification_plan` | Plan legacy: `filesToModify` + `changePlanTemplate` (tasks/symbols) + `graphEvidenceBundle`; preferir `roots[].id` en multi-root. |
 * | `validate_change_plan` | Gate 2: audita ChangePlan (files/symbols/tasks/evidence/dependsOn). |
 * | `validate_tasks_json` | Gate 2 post-Forge: `tasksJson` → ChangePlan → validate; bloquear si `BLOCKED`. |
 * | `get_definitions` | Definición de símbolo (archivo + líneas). |
 * | `get_references` | Usos de símbolo (refactor seguro). |
 * | `get_implementation_details` | Firma, props, endpoints asociados al símbolo. |
 * | `trace_reachability` | Alcance desde entrypoints (código muerto heurístico). |
 * | `check_export_usage` | Exports sin importadores. |
 * | `extract_design_tokens` | Parsing de tokens de diseño (Tailwind, CSS vars, theme). |
 * | `init_project` | Resuelve el proyecto Ariadne por remoto git y devuelve el contenido de `.ariadne-project` (solo lectura). |
 * | `review_diff` | **Review Engine**: análisis multi-lente de cambios legacy (diff/PR → reporte con confianza). |
 * | `check_breaking_changes` | Heurística de ruptura si se quitan parámetros. |
 * | `find_similar_implementations` | Búsqueda semántica de implementaciones parecidas. |
 * | `get_project_standards` | Fragmentos de config (ESLint, Prettier, tsconfig). |
 * | `get_file_context` | Archivo + imports + exports (workflow paso 2). |
 * | `analyze_local_changes` | Diff staged vs grafo (pre-commit). |
 * | `get_sync_status` | Estado de sync/indexación. |
 * | `get_debt_report` | Deuda técnica agregada (huérfanos, complejidad). |
 * | `find_duplicates` | Duplicados cross-package (fingerprints). |
 * | `get_c4_model` | C4Model JSON por nivel (`context` \| `container` \| `component`); ingest `GET/POST /c4`. |
 * | `generate_c4_diagram` | Regenera snapshots C4 + URLs HTML Archify (`POST /c4/generate`). |
 * | `diff_c4_model` | Diff entre snapshot ids (`GET /c4/diff`); compare HTML opcional. |
 *
 * @see {@link ./index.ts} registro `ListToolsRequestSchema` y despacho `CallToolRequestSchema`
 * @see Documentación de producto: `docs/notebooklm/mcp_server_specs.md`
 * @see Brownfield Forge: `docs_mcp/guias/brownfield-forge-mcp.md` → `docs://guias/brownfield-forge-mcp`
 * @see C4 / Archify: `docs_mcp/guias/c4-architecture-mcp.md` → `docs://guias/c4-architecture-mcp`
 */

/**
 * Revisión del catálogo documentado; subir si se añade/elimina una tool en `index.ts`.
 * @constant
 */
export const MCP_ARIADNE_TOOLS_DOC_REVISION = 3;
