# Guía para desarrolladores — Usa Ariadne en tu día a día

Esta guía es para quien **programa** en un proyecto indexado por Ariadne. Aquí no se explica cómo está construido Ariadne, sino **qué puedes hacer con él**, cómo conectarlo a tu editor (Cursor o Claude Code) y cómo usar las revisiones de cambios, tanto antes del commit como en cada Pull Request.

> **Resumen en 30 segundos:** Ariadne mantiene un mapa (grafo) de tu código: qué función llama a cuál, qué componente renderiza a cuál, qué props tiene cada uno. Tu asistente de IA lo consulta **antes** de editar para no romper nada, y Ariadne te avisa **del impacto de tus cambios** antes del commit y en el PR.

---

## 1. ¿Para qué me sirve?

| Quiero… | Pídele a tu asistente (ejemplos) | Herramienta que se usa |
|---|---|---|
| Que el asistente use el proyecto correcto | *«Inicializa Ariadne en este repo»* | `init_project` |
| Entender código que no escribí | *«Explícame cómo funciona la exportación a Excel»* · *«¿Qué componentes usa `Board`?»* | `ask_codebase`, `get_component_graph` |
| Saber qué rompo si toco algo | *«Voy a modificar `Header`, ¿qué impacto tiene?»* | `validate_before_edit`, `get_legacy_impact` |
| Cambiar la firma de una función con seguridad | *«Voy a quitar el parámetro `options` de `fetchData`, ¿rompe algo?»* | `check_breaking_changes`, `get_references` |
| No duplicar código | *«¿Ya existe algo para validar emails?»* | `find_similar_implementations` |
| Encontrar dónde está/se usa algo | *«¿Dónde está definido `DataTable` y quién lo usa?»* | `get_definitions`, `get_references` |
| Revisar mis cambios antes del commit | *«Revisa el impacto de mis cambios»* | `detect_changes` |
| Una revisión profunda de un diff o PR | *«Haz una revisión completa de este PR: https://github.com/…/pull/42»* | `review_diff` |
| Planear un cambio grande | *«Dame un plan para agregar cobro por membresía»* | `get_modification_plan`, `validate_change_plan` |
| Detectar código muerto o deuda técnica | *«¿Qué funciones nunca se llaman?»* · *«Diagnóstico de deuda técnica del proyecto»* | `trace_reachability`, `get_project_analysis` |
| Ver el impacto de mi PR sin pedirlo | *(automático: aparece un comentario en el PR)* | Comentario de impacto (§6) |

No necesitas memorizar nombres de herramientas: **pídelo en lenguaje natural**. Si la IA no usa Ariadne, sé explícito: *«Usa la herramienta `validate_before_edit` de Ariadne para…»*.

---

## 2. Antes de empezar

Necesitas tres cosas:

1. **Tu proyecto indexado en Ariadne.** Si no aparece (§3.5 te dice cómo comprobarlo), pide a un admin que lo registre en la web de Ariadne.
2. **Tu Secret MCP** (`ari_…`), la clave personal con la que tu editor se identifica:
   1. Entra a la web de Ariadne (por ejemplo `https://ariadne.kreoint.mx`).
   2. Abre **Perfil** (arriba a la derecha).
   3. En **Secret MCP** copia tu clave (empieza con `ari_`).
3. **Node.js 20 o superior** instalado (para el comando de conexión).

> 🔒 **Tu Secret MCP es personal, como una contraseña.** No lo pegues en chats ni lo subas al repositorio (ver §3.4).

---

## 3. Conectar tu editor

### 3.1 Cursor — un solo comando

En la **raíz del proyecto** que vas a programar, ejecuta:

```bash
ariadne link --server https://ariadne.kreoint.mx --token ari_TU_CLAVE
```

Si no tienes Ariadne instalado en tu máquina, usa la versión descargable:

```bash
npx -y github:<ORGANIZACION>/ariadne link --server https://ariadne.kreoint.mx --token ari_TU_CLAVE
```

> `<ORGANIZACION>` es la organización de GitHub donde vive el repositorio de Ariadne que usa tu equipo: `kreodevs` (origen) o el de tu fork (p. ej. `imjmedia`). Pregunta a tu admin si no estás seguro.

> Si Ariadne corre en tu propia computadora (desarrollo del propio Ariadne), basta `ariadne link` sin opciones.

Qué hace el comando por ti:

| Crea / configura | Para qué |
|---|---|
| `.cursor/mcp.json` | Conecta Cursor al servidor Ariadne con tu token |
| `.cursor/rules/ariadne-governance.mdc` | Regla permanente: el asistente valida antes de editar |
| `.cursor/skills/ariadnespecs-mcp/SKILL.md` | Guía de herramientas visible en Cursor |
| `AGENTS.md` y `CLAUDE.md` | Instrucciones para cualquier asistente (solo si no existían) |
| `.ariadne/config.json` | Datos de conexión del proyecto |
| Hook git `post-commit` | Mantiene el grafo al día con cada commit (§7) |

**Después:** reinicia Cursor (o recarga la ventana) y abre el chat. Listo para verificar (§3.5).

**Configuración manual** (si prefieres no usar el comando): edita `~/.cursor/mcp.json` (o `.cursor/mcp.json` del proyecto):

```json
{
  "mcpServers": {
    "ariadne": {
      "url": "https://ariadne.kreoint.mx/mcp",
      "headers": { "Authorization": "Bearer ari_TU_CLAVE" }
    }
  }
}
```

### 3.2 Claude Code

`ariadne link` **no configura la conexión de Claude Code** (solo crea el `CLAUDE.md` con las instrucciones). La conexión se agrega con el CLI de Claude Code:

```bash
claude mcp add --transport http --scope user ariadne https://ariadne.kreoint.mx/mcp \
  --header "Authorization: Bearer ari_TU_CLAVE"
```

- `--scope user` guarda la conexión **solo en tu usuario** (recomendado: así el token no queda dentro del repo).
- Para compartir la configuración con el equipo, usa un `.mcp.json` en la raíz **sin el token escrito**, leyéndolo de una variable de entorno:

```json
{
  "mcpServers": {
    "ariadne": {
      "type": "http",
      "url": "https://ariadne.kreoint.mx/mcp",
      "headers": { "Authorization": "Bearer ${ARIADNE_TOKEN}" }
    }
  }
}
```

Cada persona define `ARIADNE_TOKEN` en su shell (`export ARIADNE_TOKEN=ari_…`).

Verifica con `claude mcp list` o escribiendo `/mcp` dentro de Claude Code: `ariadne` debe aparecer como conectado.

Para que Claude Code siga el protocolo (validar antes de editar), ejecuta además `ariadne link` en el proyecto: crea el `CLAUDE.md` que se lo indica.

### 3.3 Otros asistentes (Windsurf, Antigravity, Aider…)

`ariadne link` también crea `AGENTS.md` y el skill de Antigravity (`.agents/skills/ariadne/SKILL.md`). La conexión MCP se configura en cada herramienta con la misma URL (`https://ariadne.kreoint.mx/mcp`) y la cabecera `Authorization: Bearer ari_…`.

### 3.4 Cuida tu token

`ariadne link` escribe tu token dentro de `.cursor/mcp.json`. **No subas ese archivo a git:**

```bash
echo ".cursor/mcp.json" >> .gitignore
```

Si un token se filtra, genera uno nuevo desde tu Perfil (el anterior deja de servir).

### 3.5 Fija el proyecto: `.ariadne-project`

Para que la IA use siempre el proyecto correcto (sin adivinar), crea en la **raíz del repo que programas** el archivo `.ariadne-project`:

```json
{ "projectId": "uuid-del-proyecto" }
```

**Casi nunca tendrás que crearlo a mano:**

- **`ariadne link`** lo crea solo si el remoto git del repo coincide con un repo indexado en Ariadne (y no pisa uno existente).
- **Pídeselo al asistente:** *«Inicializa Ariadne en este repo»* → usa la herramienta `init_project` con tu remoto git (`git remote get-url origin`), te devuelve el contenido exacto y el asistente crea el archivo. Si el remoto no coincide exactamente (por ejemplo un fork de otra organización) o hay varios proyectos posibles, te pregunta cuál es antes de escribir nada. Si el repo no está indexado, te lo dice: pide a un admin que lo registre.
- **A mano:** *«Lista los proyectos indexados»* y luego *«Crea `.ariadne-project` con el projectId de [nombre]»*.

`init_project` es de solo lectura: no escribe en tu disco, solo resuelve el proyecto.

 Este archivo **sí conviene subirlo a git**: así todo el equipo (y el comentario automático del PR, §6) usan el mismo proyecto.

### 3.6 Comprueba que funciona

En el chat de tu asistente escribe:

1. *«Lista los proyectos indexados en Ariadne»* → debe mostrar tu proyecto.
2. *«¿Está actualizado el grafo de mi proyecto?»* → usa `get_sync_status`; debe decir que está al día (no `stale`).
3. *«¿Qué impacto tiene modificar [un componente real de tu repo]?»* → debe responder con dependientes y contrato.

Si falla, ve a §9.

---

## 4. Tu flujo diario recomendado

```
1. Entender   →  «Explícame cómo funciona X»  /  semantic_search
2. Planear    →  (cambios grandes) «Dame un plan para…»
3. Antes de editar cada símbolo  →  validate_before_edit   (impacto + contrato)
4. ¿Voy a escribir algo nuevo?   →  find_similar_implementations
5. Editar
6. Antes del commit  →  «Revisa el impacto de mis cambios»  (detect_changes)
7. Abrir el PR       →  aparece el comentario de impacto automático (§6)
8. (Opcional) revisión profunda  →  review_diff
```

Si usaste `ariadne link`, la regla de Cursor (`ariadne-governance.mdc`) y el `CLAUDE.md` ya piden al asistente hacer los pasos 3 y 6 por sí solo. Tú puedes pedírselo explícitamente cuando quieras.

---

## 5. Revisar tus cambios

Hay **tres niveles**, de más rápido a más profundo. Úsalos en este orden.

### 5.1 Antes del commit: impacto de tus cambios (`detect_changes`)

**Cuándo:** siempre, antes de hacer commit. Es rápido y no gasta IA de revisión.

**Cómo:** pídeselo al asistente.

| Qué pides | Qué revisa |
|---|---|
| *«Revisa el impacto de mis cambios»* | Lo que ya agregaste con `git add` (staged) |
| *«Revisa el impacto de mis cambios sin commit, incluso lo no agregado»* | Todo lo pendiente (`all`) |
| *«Revisa solo lo que no he agregado a git»* | Solo lo no agregado (`unstaged`) |

**Qué te devuelve:** los archivos cambiados y, por cada función o componente que modificaste, eliminaste o creaste, **cuántos otros elementos dependen de él** y un nivel de riesgo:

| Tipo de cambio | Dependientes | Riesgo |
|---|---|---|
| Eliminaste un símbolo | alguno | 🔴 **ALTO** (quedan referencias rotas) |
| Modificaste un símbolo | 10 o más | 🔴 **ALTO** |
| Modificaste un símbolo | de 1 a 9 | 🟡 **MEDIO** |
| Modificaste un símbolo | ninguno | 🟢 **BAJO** |
| Símbolo nuevo | — | 🟢 **BAJO** |

**Qué hacer con el resultado:**

- 🔴 ALTO por eliminación → busca los usos con *«¿Dónde se usa `X`?»* y actualízalos en el mismo commit.
- 🔴/🟡 por modificación → revisa los dependientes que lista; si cambiaste la firma, confirma que siguen compatibles (`check_breaking_changes`).
- 🟢 BAJO → sigue adelante.

> ⚠️ El impacto se mide contra el **grafo**. Si el grafo está desactualizado (§7) el resultado puede quedarse corto. Si tienes duda: *«¿Está actualizado el grafo?»*.

### 5.2 Revisión profunda de un diff o PR (`review_diff`)

**Cuándo:** cambios de riesgo (tocan auth, datos, contratos públicos), PRs grandes, o cuando quieres una segunda opinión antes de pedir revisión humana. **Usa IA, tarda más** (puede llegar a ~2 minutos) y consume cuota del modelo del servidor: no la uses en cada commit.

**Cómo:**

- *«Haz una revisión completa de mis cambios»* → el asistente toma tu `git diff` y lo envía.
- *«Revisa este PR: https://github.com/organizacion/repo/pull/42»* → trae el diff del PR.

> **Limitación actual:** la lectura directa de PR funciona con URLs de **GitHub**. Con Bitbucket (o si el PR es privado y falla), pide: *«Haz `git diff main...HEAD` y revísalo con `review_diff`»*, que le envía el diff como texto.

**Qué entrega:** un reporte con hallazgos clasificados (críticos, moderados, informativos), cada uno con archivo y línea, explicación, acción sugerida y un porcentaje de confianza. Revisa en cinco ángulos: corrección (bugs), seguridad, seguridad del legado (romper firmas/efectos secundarios), integridad de datos y consistencia de arquitectura.

**Cómo leer la confianza general:**

| Confianza | Qué significa |
|---|---|
| **80 % o más** | Alta: el cambio parece seguro |
| **60–79 %** | Moderada: revisa a mano los hallazgos marcados |
| **Menos de 60 %** | Baja: requiere revisión manual detallada |

Los hallazgos con confianza baja se muestran solo como informativos. **Es una ayuda, no un veredicto:** verifica cada hallazgo contra el código antes de actuar, y no sustituye la revisión de una persona.

### 5.3 En el Pull Request: comentario automático de impacto

Si tu repo tiene activado el workflow (§6), **cada PR recibe un único comentario** de Ariadne que se **actualiza solo** con cada push. No necesitas pedirlo.

**Ejemplo de lo que verás:**

> ### Ariadne · impacto del PR
> 🔴 Impacto ALTO: 1 símbolo(s) de riesgo alto, 2 de riesgo medio.
>
> | Riesgo | Símbolo | Archivo | Cambio | Dependientes |
> |---|---|---|---|---|
> | 🔴 ALTO | `calculateTotals` | `src/utils/totals.ts` | Modificación | 14 (Cart, Checkout, Invoice) |
> | 🟡 MEDIO | `create` | `src/orders/orders.service.ts` | Modificación | 3 (OrdersController, …) |

**Cómo leerlo y qué hacer:**

- **Dependientes:** cuántos elementos de **otros archivos** llaman o renderizan ese símbolo (hasta 3 niveles). Entre paréntesis, algunos ejemplos.
- 🔴 **ALTO / 🟡 MEDIO:** pide que el autor del PR (o tú) confirme que esos dependientes siguen funcionando: tests, revisión manual o pregunta al asistente *«¿Qué dependientes de `calculateTotals` pueden romperse con este cambio?»*.
- **Revisores:** usa la tabla para decidir **dónde mirar primero**, no como aprobación.

**Cuándo NO verás comentario (es normal):**

- El impacto es **bajo** y no hay avisos: para no hacer ruido, no se publica nada (si ya existía un comentario, se actualiza).
- El PR no cambia archivos de código (`.ts`, `.tsx`, `.js`, `.jsx`, `.mjs`, `.cjs`).
- El PR viene de un **fork** (los forks no tienen acceso a los secretos).
- El repo todavía no tiene el workflow o la configuración (§6).

**Avisos que puede mostrar:**

- *«N símbolo(s) … no se encontraron en el grafo»*: el símbolo es nuevo para el grafo o el grafo está desactualizado; **su impacto no está contado**. Verifica a mano.
- *«Diff grande: se analizaron solo los primeros símbolos»*: PR muy grande; considera dividirlo.

**Importante:** el comentario **nunca bloquea el merge** y se calcula sobre el grafo de la **rama base** (p. ej. `main`), es decir, mide a quién afecta tu cambio hoy. Es determinístico: no usa IA, y tu código solo viaja al servidor de Ariadne.

**Diferencias con `detect_changes` (§5.1):** el comentario del PR busca cada símbolo por **archivo + nombre** (evita confundir `create` de un servicio con el de otro) y no cuenta los dependientes que están en el mismo archivo. `detect_changes` busca solo por nombre, así que con nombres muy comunes puede mostrar más dependientes de los reales.

---

## 6. Activar el comentario de impacto en un repositorio

Esta sección es para quien administra el repositorio en GitHub (se hace una vez por repo; algunos pasos, una vez por organización).

### 6.1 Requisitos

- El repo está **indexado en Ariadne** y su rama base (p. ej. `main`) se mantiene sincronizada (webhook de push).
- El repo está en **GitHub** y usa **GitHub Actions**. (Para Bitbucket Pipelines no hay workflow listo.)
- El servidor de Ariadne está en una versión que incluye el comentario de impacto (ruta `/api/review/impact`).

### 6.2 Pasos (una vez por organización)

1. **Crear un usuario bot** en Ariadne (p. ej. `ariadne-ci`) con rol **developer** (el rol sin permisos de administración) y copiar su **Secret MCP** desde su Perfil. No uses tu token personal.
2. En GitHub → *Settings* de la organización → **Secrets and variables → Actions**:
   - **Variable** `ARIADNE_URL` = `https://ariadne.kreoint.mx` (sin `/api` ni `/mcp`).
   - **Secreto** `ARIADNE_TOKEN` = el Secret MCP del bot.
   - Dales acceso a los repos que usarán el comentario.
3. En el repo de Ariadne de tu organización (`<ORGANIZACION>/ariadne`) → *Settings → Actions → General → Access*: elegir **Accessible from repositories in the organization**, para que los demás repos puedan usar la acción.

### 6.3 Pasos (por repositorio)

1. Asegúrate de que el repo tenga `.ariadne-project` con su `projectId` (§3.5), o usa la opción `project-id` del paso siguiente.
2. Crea `.github/workflows/pr-impact.yml`:

```yaml
name: PR impact

on:
  pull_request:
    types: [opened, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  impact:
    runs-on: ubuntu-latest
    continue-on-error: true
    timeout-minutes: 5
    steps:
      - uses: actions/checkout@v4
        with:
          fetch-depth: 0          # necesario para comparar contra la rama base
      - uses: <ORGANIZACION>/ariadne/.github/actions/pr-impact@master   # p. ej. imjmedia/ariadne
        with:
          ariadne-url: ${{ vars.ARIADNE_URL }}
          ariadne-token: ${{ secrets.ARIADNE_TOKEN }}
          github-token: ${{ github.token }}
          # project-id: "uuid-del-proyecto"   # solo si el repo no tiene .ariadne-project
```

3. Abre un PR de prueba que modifique una función con varios usos. En la pestaña **Actions** verás el job *PR impact*; en el PR, el comentario.

### 6.4 Qué esperar y cómo apagarlo

- **Nunca falla el PR:** si Ariadne no responde o falta configuración, el job solo muestra un aviso (`::warning::`) y termina bien.
- **Apagarlo:** borra el workflow del repo (o desactívalo en *Actions*). Los comentarios ya publicados se pueden borrar a mano.
- **Rotar el token:** crea un token nuevo para el bot y actualiza el secreto `ARIADNE_TOKEN`.
- **Seguridad:** el workflow usa solo `pull_request` (no `pull_request_target`) y permisos mínimos. No agregues pasos que ejecuten código del PR con el secreto.

---

## 7. Mantén el grafo al día

Los resultados de Ariadne son tan buenos como lo reciente que esté el grafo. Se actualiza por tres vías que se complementan:

| Vía | Cubre | Qué haces tú |
|---|---|---|
| **Live Watcher** (en segundo plano al usar el MCP local) | Cada archivo que **guardas** | Nada |
| **Hook `post-commit`** (lo instala `ariadne link`) | Cada **commit**, incluidos los de agentes o terminal | Nada. Desactivar una vez: `ARIADNE_HOOK_DISABLE=1 git commit …`. Requiere `ARIADNE_TOKEN` en tu entorno si el servidor es remoto |
| **Webhook de push** | Lo que se **sube** al remoto | Nada (lo configura un admin) |

Para comprobarlo: *«¿Está actualizado el grafo de mi proyecto?»* (`get_sync_status`). Si dice **stale**, pide a un admin un *resync* del repo desde la web antes de confiar en el impacto de cambios grandes.

> Para que el hook funcione con un servidor remoto, exporta tu token en la terminal donde haces commit: `export ARIADNE_TOKEN=ari_TU_CLAVE` (puedes dejarlo en tu `~/.zshrc`).

---

## 8. Recetas rápidas (prompts listos para copiar)

**Antes de editar**
- *«Valida antes de editar `OrderService`»*
- *«Muéstrame el contrato (props) de `ButtonGroupSelection`»*
- *«¿Qué importa y exporta `Dashboard.tsx`?»*

**Refactor seguro**
- *«Voy a renombrar `getUser` a `fetchUser`, ¿dónde se usa?»*
- *«Si cambio la firma de `createQuote`, ¿qué rompo?»*
- *«Dame un plan para mover la validación de precios al servicio, con archivos a tocar»*

**Evitar duplicados y seguir estándares**
- *«¿Ya existe algo parecido a “formatear moneda”?»*
- *«¿Qué configuración de Prettier y ESLint usa este proyecto?»*

**Limpieza**
- *«¿Qué funciones nunca se llaman desde rutas o index?»*
- *«¿Qué exports no se importan en ningún lado?»*
- *«Haz un diagnóstico de deuda técnica del proyecto»*

**Antes de commit / PR**
- *«Revisa el impacto de mis cambios»*
- *«Haz una revisión completa de mis cambios con `review_diff`»*
- *«Resume el impacto de este PR para el revisor»* (usa el comentario del PR como base)

**Proyecto y grafo**
- *«Lista los proyectos indexados»*
- *«¿Está actualizado el grafo?»*

---

## 9. Problemas frecuentes

| Síntoma | Causa probable | Qué hacer |
|---|---|---|
| El asistente no usa Ariadne | No cargó el MCP o el prompt es vago | Reinicia el editor; pide explícitamente *«Usa la herramienta `validate_before_edit` de Ariadne…»* |
| Las herramientas no aparecen | Config MCP no cargada | Revisa `.cursor/mcp.json` / `claude mcp list`; reinicia Cursor |
| `401 Unauthorized` / «Token no proporcionado» | Falta o venció el Bearer | Revisa que el header sea `Authorization: Bearer ari_…`; copia un token nuevo desde Perfil |
| `Unexpected token '<'… is not valid JSON` | La ruta `/mcp` está llegando a la web y no al MCP | Avisa a un admin (enrutamiento del servidor) |
| «Nodo X no encontrado» | El símbolo no está en el grafo (nombre mal escrito, grafo desactualizado o repo sin indexar) | Revisa el nombre; `get_sync_status`; pide un resync si es necesario |
| El impacto parece menor al real | Grafo `stale` | Sincroniza antes de confiar en el resultado |
| `review_diff` falla o tarda mucho | Servidor sin modelo configurado, diff enorme o PR de Bitbucket/privado | Envía el diff como texto, divide el cambio o avisa a un admin |
| No aparece comentario en mi PR | Impacto bajo, PR de fork, sin cambios de código o repo sin configurar | Revisa §5.3 y §6; mira el job *PR impact* en la pestaña Actions |
| El job *PR impact* muestra `::warning::` | Ariadne no respondió o falta `ARIADNE_URL`/`ARIADNE_TOKEN` | Revisa variable y secreto (§6.2); el PR no se ve afectado |
| `post-commit` dice «exige token» | Falta `ARIADNE_TOKEN` en tu entorno | `export ARIADNE_TOKEN=ari_…` |

---

## 10. Dónde seguir

- [Ayuda — MCP](/ayuda/mcp): lista completa de herramientas y ejemplos de uso.
- [Skills](/ayuda/skills): el skill que usa tu asistente y sus reglas.
- [Instalación del MCP en Cursor](/ayuda/manual/mcp-instalacion): escenarios avanzados (servidor local, túnel SSH).
- [Manual de uso](/ayuda/manual): configuración y operación del servidor (para administradores).
