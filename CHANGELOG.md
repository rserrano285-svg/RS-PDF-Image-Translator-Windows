# Changelog — PDF Image Translator Windows

Convención de versiones RS App: cada cambio visible se etiqueta con una V y se registra aquí. Versión visible actual: **V10** (`package.json`: `0.5.0`).

## V10 — PDF vectorial real, imágenes con contexto completo y OCR más rápido (2026-12-19)

- **PDF vectorial real (no rasterizado a imagen)**: `pdf-generate.ts` ahora carga el PDF original con `pdf-lib` y conserva intactos vectores, tablas, imágenes y enlaces, ocultando solo las líneas traducidas con su color de fondo real y dibujando encima texto vectorial seleccionable y buscable con `StandardFonts` (normal, negrita, cursiva, serif y mono). Los caracteres fuera de WinAnsi (chino, japonés, coreano, árabe, ruso, polaco, turco) usan un recorte PNG de alta resolución solo para ese bloque.
- **Agrupación de párrafos y OCR en PDFs escaneados**: `pdf-render.ts` agrupa renglones contiguos en párrafos completos para traducir con contexto gramatical, detecta el tamaño real desde la matriz `transform`, detecta negrita/cursiva/serif y aplica OCR local automáticamente solo si una página no tiene capa de texto.
- **Traducción de imágenes sin «Spanglish»**: `image-translate.ts` traduce siempre la oración/párrafo completo **antes** de repartir la traducción entre segmentos de color (evita casos como «Seguir the dinero» o «Compré» sin contexto).
- **Borrado limpio y protección de logos**: el muestreo de fondo y tinta lee siempre desde la copia inmutable `sourceCtx`; en fondos lisos usa relleno sólido, en degradados usa gradiente suave y en fotos/mapas complejos aplica una tarjeta translúcida redondeada (estilo Google Translate) en lugar de barras borrosas. Se añade soporte de contorno (`strokeText`) para titulares de póster y se eliminan los parches específicos de imágenes concretas.
- **Mucho más rápido**: `ocr.ts` implementa un pool de Workers de Tesseract reutilizable entre pasadas y las pasadas `invert`/`bright` solo se ejecutan cuando la imagen es oscura o el OCR inicial encontró poco texto.
- **Traductor mejorado**: `translate.ts` añade caché en memoria, deduplicación de cadenas repetidas, protección de URLs/`@usuarios`, timeouts en los 3 proveedores y soporte real del idioma de origen (`fromLang`) tanto en PDF como en imágenes.
- **UI y limpieza**: versión centralizada en `src/version.ts` (`V10`), `package.json` actualizado a `0.5.0`, soporte de filtro `webp` al guardar en Electron, corrección de clase visual `.dragging`, eliminación de archivos muertos (`src/App.zip`, `src/services/pdf-text.ts`) y pruebas unitarias nuevas para `translate.ts` y el motor vectorial de PDF.

## Mejora — Modo IA opcional para pósters (V10, 2026-12-19)

- Nuevo servicio `gemini-vision.ts`: usa el modelo de **edición de imágenes** `gemini-nano-banana-2.1` para reemplazar el texto por su traducción conservando fondo, tipografía, colores, tamaños y posiciones (sin recuadros). Requiere API key y acceso al modelo en el tier de la cuenta.
- Ajuste opcional en la UI: activar «Usar IA», elegir proveedor (Gemini o **Cloudflare Workers AI**) y pegar credenciales; se guardan solo en este equipo (`localStorage`). Sin credenciales se sigue usando el OCR local.
- Cloudflare Workers AI usa `@cf/black-forest-labs/flux-2-klein-4b` (SDXL fue deprecado en 2026-11-20), con entrada multipart y reducción a 512 px; ofrece cuota diaria gratuita como alternativa cuando Gemini agota su cuota de imágenes.
- Cuando el modo IA está activo, se dibuja la traducción sobre recuadros limpios, con contorno de texto reducido y sin forzar negrita.
- El OCR local añade un fallback con otros modos de segmentación y ya no descarta frases con contracciones (`I'm`, `I'll`) como ruido.
- Aviso de privacidad: con IA activa la imagen se envía a Google; sin IA nada sale del equipo.

## V9 — Alineación de capturas y protección del logo (2026-12-10)

- Las capturas con muchas líneas se traducen renglón por renglón, aunque el OCR detecte menos de 20 líneas; se conserva el modo existente para páginas densas.
- Se normalizan las cajas OCR con posiciones de palabra para recuperar títulos unidos y filtrar ruido de interfaz.
- Las cajas de borrado no invaden logos cuando una lectura espuria empieza antes del texto; las líneas desplazadas se alinean con los títulos vecinos.
- La traducción mantiene el tamaño y el ancho del panel de origen, evita desbordamientos y preserva «GENIUS» en «GENIUS Act».
- La app abre en modo oscuro de forma predeterminada y respeta la preferencia de tema guardada.
- La versión visible de la app, el nombre del instalador y el README se actualizan a V9.
- El icono de Windows muestra «Image Translator» en azul y se carga correctamente en la ventana y el acceso directo.
- El instalador V9 puede generarse sin certificado de firma; Windows podría advertir que el publicador es desconocido.

## V8 — Corrección del logo en la app de escritorio (2026-12-10)

- Se corrigió la ruta del logo de marca para que cargue con la ruta relativa usada por el paquete de producción de Electron.
- Se reemplazaron los metadatos de plantilla de Create React App por el nombre, idioma y descripción reales del producto.
- El empaquetado de Windows ahora exige un certificado de firma de código para impedir generar por accidente instaladores sin firma.

## V7 — Conservación del diseño de documentos densos (2026-12-10)

- Las páginas con texto denso traducen los renglones detectados por OCR sin reagruparlos en párrafos, conservando el orden, la separación y las viñetas del original.
- Se mantienen sin cambios las líneas que no deben traducirse, como enlaces y marcas.
- Validado con `photo_2026-12-09_20-31-09.jpg`: mismo tamaño (732×1280), contenido hasta el mismo renglón inferior (757 px) y salida JPEG. El OCR sigue local y no se envían imágenes a servicios externos; la traducción conserva los proveedores existentes.
- Pruebas enfocadas: 25/25; compilación de producción correcta.

## V6 — Recuperación de titulares estilizados (2026-12-10)

- Se agregaron pasadas locales de OCR para recuperar números decorativos y unir fragmentos de titulares como «114 OUT OF 115 CHARGES».
- Se reconstruye «FOUND GUILTY OF» cuando el OCR confunde la primera palabra, y se reemplazan las detecciones parciales para borrar el texto inglés restante.
- La mejora se validó con el póster de Manchester City; el escudo permanece intacto y la salida conserva JPEG. No se envían imágenes a servicios externos.

## V5 — Formatos de salida seguros y repositorio consolidado (2026-12-09)

- La salida conserva el formato solicitado: un PDF siempre se guarda como `.pdf` y una imagen conserva PNG, JPEG/JPG o WebP según el archivo original.
- GIF, BMP y formatos no exportables por Canvas se convierten de forma segura a PNG.
- Se eliminó una restricción vertical fija heredada de una fotografía específica, para que la traducción funcione con imágenes de cualquier tamaño.
- Se actualizaron las pruebas de formatos y se corrigió la advertencia de lint relacionada con la versión del proyecto.

## Mejora — Selector de idioma de origen con el mismo estilo (2026-12-03)

- «Detectar idioma» usa ahora el mismo estilo que el selector «Traducir a» (mismo borde, relleno y redondeo).

## Características — Caja de color, raya decorativa y control de tamaño (2026-12-03)

- **Caja de color**: el programa detecta si el texto está sobre una capa/liso y conserva la caja con su color original. La caja crece hasta 35 % más ancho para que quepa el texto español; si aun así no cabe, se achica la letra (igual que hace Google).
- **Raya decorativa**: se detecta la raya fina debajo del titular y el texto se limita para quedarse por encima de ella, sin tacharla.
- **Tamaño**: el titular grande conserva el tamaño del original con poca holgura vertical. El texto pequeño sigue un poco más grande, como se pidió antes.
- **Marcas RS-Pdf/Confidential**: se añadieron patrones en `isHandleOrBrand` para que “RS‑Pdf”, “Confidential” y marcas similares no se envíen al traductor.
- Pruebas de regresión actualizadas: suite **15/15**.

## Corrección — Frases partidas y texto superpuesto (2026-12-03)

- El OCR partía una misma frase en dos bloques («You see where» / «done better or taken a different»), que se dibujaban encimados. Ahora los bloques contiguos sin signo de puntuación se unen **antes** de borrar y dibujar (`mergeOverlappingParagraphs`).
- Cada traducción se limita al hueco real hasta el siguiente bloque, para que las líneas no se encimen.
- El color del texto se lee de la imagen original, nunca del canvas ya modificado.
- Botones de guardar visualmente idénticos a «Traducir imagen».
- Pruebas de regresión para duplicados, frases partidas y columnas separadas: suite **14/14**.

## Mejora — Botón de guardar con estilo principal (2026-12-03)

- «Guardar imagen traducida» y «Guardar PDF traducido» usan ahora el mismo estilo azul que «Traducir imagen».

## Corrección — OCR sobre imagen inmutable y deduplicación (2026-12-03)

- Todas las pasadas de OCR, incluida la búsqueda de líneas vecinas, leen una **copia inmutable** de la imagen original; nunca el canvas donde ya se borró y dibujó.
- Las detecciones de las tres pasadas se **deduplican** antes de agrupar (`dedupeOcrWords`).
- Un bloque ya traducido no se borra ni se dibuja dos veces (`coveredFraction` sobre `doneBoxes`).
- Pruebas nuevas para duplicados y para la fuente del OCR secundario (`ocrCanvasFor`): suite **10/10**.

## Corrección — Texto centrado, marcas y confianza (2026-12-02)

- Las líneas centradas se agrupan por su centro y la traducción se vuelve a centrar en el mismo eje.
- Se recuperan palabras con confianza algo menor pegadas a palabras seguras («could've», «different»).
- Usuarios, marcas y sitios (`SourceMessages`, `@usuario`, `sitio.com`) no se traducen.
- Prueba enfocada `image-translate.test.ts` sobre `isHandleOrBrand`; suite 8/8.

## Mejora — Idioma de origen y contexto de frase (2026-12-02)

- `ocr.ts`: nuevo `ocrLanguages(source)`. El OCR respeta el idioma elegido; en automático prueba varios idiomas (`REACT_APP_OCR_AUTO_LANGS`, por defecto `eng,spa`).
- La interfaz permite elegir el idioma del archivo y se pasa al motor de imagen.
- La traducción se hace primero sobre el **párrafo completo** para conservar contexto; si el número de palabras no coincide con los segmentos de color, se vuelve a la traducción por tramos.
- Pruebas nuevas: `ocr.test.ts` e `image-translate.test.ts`. Suite: 8/8 en verde.

## Corrección — Etiquetas de mapa y contraste (2026-11-30)

- La etapa 2 también descarta etiquetas cortas de mapa aunque el OCR las lea en minúsculas («UN gardena»).
- `pickInk` solo conserva la tinta original si contrasta de verdad; con fondo oscuro usa blanco para que el título se lea.

## Corrección — Agrupación por solapamiento vertical (2026-11-30)

- Las palabras se agrupan por **solapamiento vertical** en vez de por altura: aguanta las cajas irregulares que produce la sombra del título.
- Una cifra gigante como «119» nunca se une a texto de otro tamaño.
- Al formar párrafos, una línea contigua de tamaño muy distinto ya no salta a la de más arriba.
- Los números sueltos («19») se aceptan con menos confianza del OCR.
- Registro `[traductor] párrafos (etapa 1)` en consola.

## Corrección — Agrupar líneas por tamaño similar (2026-11-30)

- Una palabra solo se une a una línea si su tamaño es parecido: una cifra grande («119») ya no mezcla líneas de texto más pequeño.
- Los huecos se miden con la altura típica de las palabras, no con la mayor.
- Líneas de tamaños muy distintos ya no se unen en el mismo párrafo: cada una conserva su tamaño y color.
- Registro `[traductor] párrafos` en consola.

## Corrección — Concordancia en frase partida (2026-11-29)

- Las correcciones de español se aplican a la **frase completa** (uniendo los segmentos de color) y luego se redistribuyen entre ellos. Antes cada segmento veía solo una parte y «LA LIGA ES» + «¡AMAÑADO!» no se corregía.
- «amparado/amaparado» → «amañado/a», concordancia con «liga» y «es amañado» → «está amañada», ahora sin depender de que el OCR lea «rigged».

## Corrección — «La liga está amañada» (2026-11-29)

- Las correcciones de género y verbo se aplican siempre que la traducción salga «es amañado / es ¡amañada», sin depender de que el OCR leyera «rigged».
- Si la frase habla de la liga se usa «amañada»; «amparado/amaparado» se cambia por «amañado/a».
- Se agrega el signo de apertura «¡» cuando la frase termina en «!» y no lo tiene.
- Se mantienen los topes de tamaño que evitan borrar la foto.

## Corrección — Falsos títulos en la foto (2026-11-29)

- Se ignoran palabras del OCR más grandes del 12 % del alto de la imagen o del 90 % del ancho (rayas amarillas y zonas claras del estadio).
- La altura del título usa la **mediana** de las palabras, no la mayor.
- Se descartan palabras de tamaño muy distinto al resto dentro del título.
- Se rechazan bloques de más de 6 líneas o más del 25 % del alto de la imagen: se saltan en vez de borrar la foto.
- La búsqueda de la línea vecina tiene un alcance máximo de 160 px y solo acepta una línea del mismo tamaño.

## Corrección — Línea superior del título (2026-11-29)

- `ocr.ts` permite leer un bloque de texto recortado con una opción nueva.
- Cuando se detecta el título, se recorta y amplía la franja vecina, se convierte a blanco y negro y se lee como bloque; si parece una frase real y de tamaño similar, se une al título.
- Corrección de `rigged`: «amañada» cuando habla de la liga, «amañado» en otros casos; «ES ¡AMAÑADA!» → «ESTÁ AMAÑADA» y el signo «¡» al inicio.
- Mensajes de depuración `[traductor]` en consola para ver qué leyó el OCR.

## Corrección — Título de abajo (2026-11-29)

- La etapa 2 junta todas las palabras claras que faltaron y las reagrupa en una sola frase, con interlineado algo mayor para que las dos líneas del título queden juntas.
- Corrección de traducción: `rigged` → `amañado/amañada` en vez de `amparado/amaparado`.
- Filtro más estricto para texto falso del OCR (logos, marcas de agua tipo «© XPB / Alamy» o «No» suelto).
- Mensaje de depuración `[traductor] palabras candidatas (etapa 2)` en la consola.

## Mejora — Letras más grandes (2026-11-29)

- El tamaño inicial de partida sube de `h × 1.05` a `h × 1.2`.
- Cada párrafo puede crecer hacia abajo hasta un 90 % de su alto original (antes 60 %), sin tocar el párrafo siguiente.
- Se mantiene el título con colores por tramo y la traducción por palabras.

## Mejora — Colores por palabra al traducir (2026-11-29)

- La traducción se dibuja **palabra por palabra**, conservando el color del tramo original de cada una.
- El texto fluye entre renglones, así que el color se mantiene aunque se parta en varias líneas.
- Los titulares en mayúsculas separan los tramos de colores (p. ej. «FORMER» en amarillo y el resto en blanco).
- Si la tinta no contrasta con el fondo ya borrado se usa blanco o negro para que se lea.

## Corrección — Reescritura de image-translate (2026-11-29)

- Se elimina la segunda pasada que dibujaba encima de la traducción; el respaldo por líneas solo corre si el OCR por palabras no encontró nada.
- La caja de borrado cubre el **párrafo completo**, con 3 px de margen.
- Si el fondo es liso se rellena con la mediana del borde; si es foto o degradado se **interpola entre los cuatro bordes** en vez de pintar blanco.
- Se conserva el color original del texto y solo se cambia a blanco/negro si no contrasta.
- Se ignoran fragmentos con menos de 3 letras (ruido tipo «EF yo» o marcas de agua).
- OCR a hasta **1600 px** con una pasada normal y otra invertida para texto blanco sobre fondo oscuro.
- Los titulares en mayúsculas usan fuente condensada **Impact** y el texto se ajusta al cuadro.

## Corrección — Auditoría de traducción de imágenes (2026-11-28)

- Se filtran palabras del OCR con confianza < 65, altura < 10 px o menos de 2 letras (basura como «EF yo»).
- Las palabras se agrupan en **párrafos** y se traducen completos en vez de línea por línea.
- Dos pasadas: primero se tapan todas las cajas (margen de 3 px) y después se dibujan todos los textos, para que ningún rectángulo borre una traducción.
- El color de fondo se toma de la **mediana de un anillo** alrededor del párrafo.
- Búsqueda **binaria** del tamaño de fuente con `measureText` para que el párrafo quepa en ancho y alto.

## Mejora — Nombre incremental al guardar (2026-11-28)

- Al guardar un PDF o imagen se sugiere el nombre original con número: `nombre1.pdf`, `nombre2.pdf`, etc.
- El contador se guarda por nombre base en `localStorage`.

## Corrección — Texto sobre foto (2026-11-28)

- `uniformBand`: si el fondo de la línea no es liso, se conserva el texto original en vez de destruir la foto.
- Las líneas sobre fondo liso se rellenan con el color del borde limpio y se dibujan en una sola línea.

## Mejora — Fondos con foto (2026-11-28)

- Intento de borrado estirando una franja; se descartó porque la franja contenía texto y generaba manchones (ver corrección posterior).
- Se conservan las mejoras recibidas: una sola línea cuando el texto no cabe, ancho real de las palabras y fuentes Unicode.

## Corrección — Guardar en Descargas (2026-11-27)

- El botón «Guardar archivo traducido» abre el diálogo con **Descargas** como carpeta inicial; el usuario puede elegir otra si quiere.
- Se eliminaron las etiquetas de versión del nombre visible de la app; las versiones viven aquí y en las notas de release.
- El mockup de diseño se guarda en `docs/pdf-mockup.html`, dentro del proyecto (nada de archivos del programa en Documentos).

## V4 — Colores y formato conservados en imágenes (2026-11-27)

- `src/services/ocr.ts` devuelve también las **palabras** con sus coordenadas (`OcrWord`).
- `src/services/image-translate.ts` agrupa las palabras en líneas, detecta el color de la tinta de cada palabra y divide la línea en tramos de igual color (etiqueta roja + resto blanco).
- El fondo se obtiene del color dominante de la zona: se conservan fondos negros, claros y banners de color, sin rectángulos grises.
- La traducción se ajusta en ancho **y** alto hasta la siguiente línea, evitando que las líneas se pisen.
- Insignia y pie de página actualizados a V4; sin cambios en la traducción de PDFs.

## V3 — Cristal claro (2026-11-27)

- Interfaz cristal claro con acentos azules y gradientes suaves, basada en el mockup `pdf-mockup.html`.
- Modo claro por defecto; el botón de la cabecera alterna a cristal oscuro y guarda la preferencia en `localStorage`.
- Insignia `V3` en la cabecera y texto de versión actualizado en el pie y el README.
- Botones de resultado renombrados a «Guardar PDF traducido» / «Guardar imagen traducida».
- Barra de progreso con indicador animado visible.
- Sin cambios en los servicios de OCR, traducción ni generación de PDF.

## V2 — Cristal oscuro

- Interfaz cristal oscuro, logo renovado, detección de orientación para impresión y enlace de donación.
