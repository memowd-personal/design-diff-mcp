# Design Diff MCP

Extensión local de Claude Desktop (MCP) que compara cada export de [Claude Design](https://claude.ai) contra su última versión enviada y resalta las zonas cambiadas, antes de que el diseño llegue a desarrollo.

## El problema

Claude Design guarda solo y no tiene historial de versiones. Si desarrollo trabaja sobre el diseño vivo, cualquier cambio posterior le llega sin aviso: una edición sobre algo ya aprobado, o un cambio que el modelo hizo sin que nadie lo pidiera.

La idea es **congelar al enviar**: cada versión que el diseñador manda a revisión se exporta, se compara contra la anterior y queda inmutable (con su hash) en el ticket. Lo aprobado es exactamente lo que se implementa.

## Tools

El diseñador exporta desde Claude Design el PNG del artboard y el proyecto completo (Entire project, .zip), y le habla a Claude. No renombra ni mueve archivos.

1. **"Revisá el login"** → `preview_version(pantalla)` toma el export más reciente de esa pantalla en Descargas (`login@1x.png`, `login@2x-3.png`, `login@1x_1.png`…) y el zip del proyecto más reciente, y los compara contra la última versión congelada. Responde con el **diff del fuente** (las líneas del `.dc.html` del artboard que cambiaron) y el **diff visual** (porcentaje e imagen con las zonas en rojo), más el hash de la revisión. El fuente es la evidencia: el visual también marca desplazamientos y diferencias de render entre apps, y sin el fuente Claude llega a inventar explicaciones para esas marcas. Avisa si el export tiene más de una hora, si el PNG y el zip se exportaron con más de 10 minutos de diferencia, o si los tamaños no coinciden.
2. **"Mandalo, pedí X"** → `freeze_version(pantalla, hash, nota)` congela ese mismo PNG y su fuente como la versión siguiente, con la nota del pedido. Exige el hash de la revisión: si el PNG o el zip cambiaron desde entonces, no congela. Nunca sobrescribe una versión y rechaza un export idéntico al anterior.

3. **"Mandalo a KAN-4"** → `submit_version(pantalla, ticket, hash, nota)` hace lo mismo que congelar, pero primero en Jira: adjunta al ticket el PNG, el `.dc.html` y el diff visual contra la versión anterior, comenta el pedido con los hashes SHA-256 y el diff del fuente, y mueve el ticket a "En revisión". Si Jira falla, no congela nada.
4. **"¿El login sigue siendo el aprobado?"** → `verify_version(pantalla, ticket)` baja la última versión adjunta en el ticket y la compara con el export actual. Detecta si alguien editó el diseño después de enviarlo.

### Jira

En Claude Desktop, la configuración de la extensión pide el sitio (`https://tuempresa.atlassian.net`), el email y un API token (id.atlassian.com → Security → API tokens). El token se guarda como dato sensible. Para desarrollo local también se lee `~/.design-diff-jira` con líneas `JIRA_URL=`, `JIRA_EMAIL=` y `JIRA_TOKEN=`. El estado de revisión es "En revisión" por defecto; se cambia con `JIRA_REVIEW_STATUS`.

El nombre de pantalla se valida (`^[\w-]+$`) para que el modelo no pueda salir de la carpeta.

```
~/DesignDiff/
├── inbox/       opcional: un export puesto a mano (login.png) gana sobre Descargas
├── versiones/   login-v1.png + login-v1.dc.html, login-v2…, y registro.jsonl (hashes, nota, origen, fecha)
└── diffs/       imágenes de diff que genera la tool
```

La carpeta raíz se puede cambiar con `DESIGN_DIFF_DIR` y la de descargas con `DESIGN_DIFF_DOWNLOADS`.

Comparación con [pixelmatch](https://github.com/mapbox/pixelmatch) y pngjs, hash con `node:crypto`: JavaScript puro, sin dependencias nativas, corre con el Node que trae Claude Desktop.

## Qué aprendimos de los exports de Claude Design

Pruebas con un diseño ficticio ("Nimbo": login y dashboard).

| Prueba | Resultado |
|---|---|
| PNG exportado dos veces, a 1× y a 2× | Idénticos byte a byte (mismo SHA-256) |
| PNG tras recargar Claude Design | Mismo SHA-256 que en la sesión anterior |
| Fuente del proyecto exportado dos veces | Idéntico; solo cambia `_runtime/` cuando se actualiza el runtime |
| Cambio acotado ("Iniciar sesión" → "Entrar") | 363 px (0,02%) solo en el botón; 1 línea del fuente |
| Cambio amplio (traducir al inglés y centrar el footer) | 16 líneas del fuente, todas explicadas por el pedido |
| Cambio vago ("haz el botón más llamativo") | 1 línea del fuente: solo el botón; 0,45% visual |

- **El export es determinista**, así que cualquier diferencia es un cambio real: no hace falta calibrar un umbral contra ruido.
- **La escala se elige al exportar** (1× o 2×) y **los archivos vienen nombrados por artboard** (`login@1x.png`; el zip "All artboards" trae `login.png`, `dashboard.png`).
- **"Entire project" trae el fuente** de cada artboard (`*.dc.html`: HTML legible con estilos inline) y un `canvas.json` con el índice de artboards. Un diff de texto del fuente muestra exactamente qué valores cambiaron, sin normalizar.
- **El diff visual exagera los cambios en cadena** (un texto más corto mueve todo lo de abajo); el del fuente muestra que fue una sola edición.
- **Con solo el diff visual, Claude inventa.** En la primera prueba real en Claude Desktop, el desplazamiento de un link nuevo más el ruido de render (v1 exportada desde Desktop, v2 desde Chrome) pintaron de rojo un botón que no había cambiado, y Claude explicó un "cambio del botón" inexistente. El diff del fuente mostraba +1 línea. Por eso el fuente va primero en la respuesta.
- **Un diff se revisa contra el pedido:** sin saber qué se pidió, un cambio amplio legítimo y una deriva del modelo se ven iguales.
- En estas pruebas, Claude Design respetó el alcance de cada pedido. La herramienta es una red de seguridad que lo verifica en cada envío.

| Cambio acotado | Traducción | Pedido vago |
|---|---|---|
| ![](docs/diff-cambio-acotado.png) | ![](docs/diff-traduccion.png) | ![](docs/diff-pedido-vago.png) |

## Validar con tus propios diseños

`npm run check -- antes.png despues.png [threshold]` compara dos exports desde la terminal, con el mismo motor.

| # | Caso | Qué hacer en Claude Design | Esperado |
|---|---|---|---|
| 1 | Ruido | Exportar el mismo artboard dos veces | 0 píxeles |
| 2 | Ruido tras recargar | Exportar, recargar, exportar | 0 píxeles |
| 3 | Edición directa | Cambiar un texto o un color en el canvas | Solo esa zona |
| 4 | Cambio por pedido | Pedir un cambio puntual sobre un elemento | Esa zona; otra marca es deriva |
| 5 | Tamaño | Cambiar el tamaño del artboard o la escala | Aviso de tamaños distintos |

## Roadmap

- **v0 (hecho):** `preview_version` local con diff visual.
- **v0.2 (hecho):** toma de exports desde Descargas y `freeze_version` local.
- **v0.3 (hecho):** diff del fuente (`*.dc.html` del export "Entire project", ignorando `_runtime/`), con un lector de zip y un diff de líneas sobre la stdlib de Node.
- **v0.4 (hecho):** `submit_version` y `verify_version` sobre Jira Cloud REST v3, con `fetch` nativo. Probado contra un sitio real de Jira Cloud y con un Jira simulado en los tests.
- **Próximo:** probarlo con un diseñador real; varias pantallas por envío.
- **v2:** repo compartido con el historial de versiones, avisos a desarrollo, varios diseñadores.

## Desarrollo

```bash
npm install
npm test          # motor de comparación + servidor MCP de punta a punta
npm run check -- antes.png despues.png [threshold]
npm run pack      # genera design-diff-mcp.mcpb (doble clic para instalar en Claude Desktop)
```
