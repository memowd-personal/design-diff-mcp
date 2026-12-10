# Design Diff MCP

Extensión local de Claude Desktop (MCP) que compara cada export de [Claude Design](https://claude.ai) contra su última versión enviada y resalta las zonas cambiadas, antes de que el diseño llegue a desarrollo.

## El problema

Claude Design guarda solo y no tiene historial de versiones. Si desarrollo trabaja sobre el diseño vivo, cualquier cambio posterior le llega sin aviso: una edición sobre algo ya aprobado, o un cambio que el modelo hizo sin que nadie lo pidiera.

La idea es **congelar al enviar**: cada versión que el diseñador manda a revisión se exporta, se compara contra la anterior y queda inmutable (con su hash) en el ticket. Lo aprobado es exactamente lo que se implementa.

## Tool

`preview_version(pantalla)` compara `inbox/<pantalla>.png` contra la versión más alta de `versiones/`. Responde "sin cambios", o el porcentaje cambiado más la imagen con las zonas en rojo. Si los tamaños no coinciden, avisa y compara el área común. El nombre de pantalla se valida (`^[\w-]+$`) para que el modelo no pueda salir de la carpeta.

```
~/DesignDiff/
├── inbox/       export nuevo, con el nombre de la pantalla: login.png
├── versiones/   versiones enviadas: login-v1.png, login-v2.png…
└── diffs/       imágenes de diff que genera la tool
```

La carpeta raíz se puede cambiar con `DESIGN_DIFF_DIR`.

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
- **v1:** diff del fuente (`*.dc.html` del export "Entire project", ignorando `_runtime/`), toma automática de los exports desde Descargas, y congelar en el ticket (`submit_version`, `verify_version`) por la API del gestor de tickets.
- **v2:** repo compartido con el historial de versiones, avisos a desarrollo, varios diseñadores.

## Desarrollo

```bash
npm install
npm test          # motor de comparación + servidor MCP de punta a punta
npm run check -- antes.png despues.png [threshold]
npm run pack      # genera design-diff-mcp.mcpb (doble clic para instalar en Claude Desktop)
```
