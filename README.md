# threejs-gi-engine

Iluminación global **dinámica, en tiempo real** para three (WebGL2), al estilo de Lumen pero con
la técnica de **DDGI** (*Dynamic Diffuse Global Illumination*, Majercik et al. 2019,
<https://jcgt.org/published/0008/02/01/>): una grilla de sondas que se actualiza **cada cuadro**
trazando rayos en la GPU (sin RTX: el BVH de [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh)
leído desde un shader de fragmentos). Mover el sol, prender una lámpara emisiva o arrastrar un
objeto cambia la luz rebotada en una fracción de segundo.

Es un experimento aparte del render engine (que hornea una grilla de sondas de forma progresiva):
acá no hay horneado.

**0.2**: presets de calidad y presupuesto automático por ms, reubicación y clasificación de sondas
(Majercik et al. 2021), y detalle de contacto en pantalla. Ver [Calidad](#calidad-020) y las
[mediciones de 0.2](#mediciones-020-rtx-3060).

```js
import * as THREE from 'three';
import { createGI } from 'threejs-gi-engine/three';

const gi = createGI({
  THREE, renderer, scene,
  sun: dirLight,                       // o { direction: [x, y, z], color, intensity }
  sky: { top: '#5b8fd9', bottom: '#b9a58c', intensity: 1 },   // o envMap: texturaEquirect
  bounds: 'auto',                      // o { min: [x, y, z], max: [x, y, z] }
  quality: 'media',                    // 'baja' | 'media' | 'alta' | 'ultra' (sondas, rayos, atlas, presupuesto)
  budgetMs: 4,                         // ms de GPU por cuadro: ajusta las sondas por cuadro solo
  relocation: true, classification: true,   // correr las sondas metidas en paredes; no trazar las que no aportan
  contact: true,                       // AO de contacto en pantalla sobre la luz indirecta
});
gi.apply(scene);                       // parcha los MeshStandard/PhysicalMaterial

// objetos que se mueven y afectan la GI (tiñen, tapan): antes de crearla
caja.userData.giDynamic = true;
// una lámpara: malla emisiva que ilumina el entorno a través de las sondas
lampara.userData.giDynamic = true; lampara.userData.giLight = true;

renderer.setAnimationLoop((t) => {
  gi.update(dt, camera);               // antes de renderer.render (la cámara, para el contacto)
  renderer.render(scene, camera);
});
```

Necesita en el importmap `three` (≥ 0.187) y `three-mesh-bvh` (≥ 0.10.1). Sin build.

## Cómo funciona

Por cuadro (`update`):

1. **Dinámicos**: si algo con `userData.giDynamic` se movió (o cambió su material), se reescriben
   sus posiciones del mundo en la geometría dinámica, `refit()` de su BVH y se suben sus texturas.
2. **Trazado** (un pase de fragmentos, cada píxel = sonda × rayo): direcciones de una espiral de
   Fibonacci esférica **girada al azar cada cuadro**. En el impacto (el más cercano de los dos BVH,
   estático y dinámico): sol directo (Lambert × un rayo de sombra), luces emisivas analíticas
   (esferas con rayo de sombra), emisivo, y la **irradiancia de la propia grilla del cuadro
   anterior × albedo** (rebotes infinitos por realimentación, × `energy`). Si no pega: el cielo.
   Si pega en una cara de atrás (la sonda está metida en algo), no aporta luz y la distancia se
   acorta.
   Los primeros `fixedRays` (32) rayos **no giran** (siempre las mismas direcciones): con esos se
   reubica y clasifica. Las sondas **apagadas** tiran solo esos (el resto de los píxeles sale sin
   trazar), así cuestan poco pero se vuelven a prender si se les acerca algo.
3. **Mezcla**: dos pases sobre atlas octaédricos (HalfFloat, con borde de 1 texel para el
   bilineal): irradiancia (8×8 por sonda, coseno) y distancia media y media² (16×16, coseno^50,
   normalizada por `maxDistance`), con **histéresis**. Ping-pong: se lee el atlas anterior y se
   escribe el otro. Con `probesPerFrame` solo se actualiza un subconjunto rotativo.
   Las sondas se recorren en un orden disperso (paso ≈ 0,618 × total), así cada tanda de
   `probesPerFrame` es una muestra pareja de toda la grilla y cuesta lo mismo cuadro a cuadro.
4. **Reubicación y clasificación** (un pase chico, textura de nx × ny·nz con corrimiento y estado
   por sonda): con los rayos fijos, si más de `backfaceThreshold` (25 %) pegan caras de atrás la
   sonda está metida en algo y se corre atravesando la cara de atrás más cercana; si está a menos
   de `minFrontface` de una superficie, se separa; si no tiene nada cerca, vuelve de a poco a su
   lugar. Nunca sale del elipsoide de 0,45 × el espaciado. Se apaga si sigue adentro de algo o si
   no hay ninguna superficie a menos de la diagonal de su celda (nadie la usa). La referencia
   probada está en `src/relocation.js`.
5. **Lectura** (`apply`): `onBeforeCompile` (+ `customProgramCacheKey`) agrega a la irradiancia
   indirecta difusa de three la de la grilla: las 8 sondas de la celda con pesos trilineal ×
   dirección × **Chebyshev** con la distancia (para que la luz no pase las paredes), con normal
   bias y view bias, en las **posiciones reubicadas**; las apagadas pesan × 0,001 (solo cuentan si
   las 8 lo están). Convive con la luz ambiente (dejala baja: la grilla ya tiene el cielo).
6. **Contacto** (opcional, `update(dt, camera)`): normales y profundidad de la escena a media
   resolución, AO tipo Alchemy (12 muestras en espiral, radio ≈ 0,6 × espaciado), blur bilateral
   separable y, en el material, subida bilateral por profundidad y AO con rebotes según el albedo
   (Jimenez 2016). **Multiplica solo la luz indirecta difusa** (grilla + ambiente): no toca el sol
   directo ni el color final.

La luz directa del sol en lo que se ve la sigue poniendo three (una `DirectionalLight` con sus
sombras). La grilla aporta la indirecta, la del cielo y la de las lámparas emisivas.

**Convergencia rápida**: si el sol o el cielo cambian (más de `sunThreshold` grados o 5 % de
color), o una lámpara cambia, la histéresis baja a `convergence.hysteresis` y vuelve de a poco en
`convergence.frames` cuadros. Cuando se mueve un objeto dinámico, solo las sondas **cerca de
donde estaba y de donde está** (`convergence.localRadius` celdas) usan `localHysteresis`.
`reset()` olvida todo (la próxima vuelta pisa la grilla).

### Objetos dinámicos y emisivos

- `userData.giDynamic`: la malla va a un BVH aparte, en coordenadas del mundo, que se reajusta con
  `refit()` cuando se mueve. Así **tiñe** lo que tiene cerca y **tapa** luz rebotada. Costo
  medido: ~0,2–0,9 ms de CPU por cuadro en que algo se mueve (2 000–10 000 triángulos dinámicos;
  incluye reescribir posiciones, refit y volver a subir las 4 texturas del BVH), y ~1 ms más de
  GPU por cuadro el trazado contra el segundo BVH. `refit` no cambia la forma del árbol: si los
  objetos se alejan mucho entre sí el BVH dinámico empeora; `rebuild()` lo rearma. Los
  dinámicos con skinning o morphs se trazan en su pose de reposo.
- `userData.giLight` (además de un `emissive` > 0): la malla es una **luz analítica** (su esfera
  envolvente, radiancia = `emissive × emissiveIntensity`). La sonda la suma con su ángulo sólido ×
  coseno y una sombra suave (un rayo a un punto al azar de la esfera), y en cada impacto se suma
  su luz directa con un rayo de sombra. Sin ruido aunque la lámpara sea chica. Hasta
  `maxLights` (4).
- Un emisivo sin `giLight` (un panel grande en el techo) entra cuando un rayo le pega: anda bien
  si es grande; si es chico hace ruido.

## Calidad (0.2.0)

`quality` pone de una vez (lo que pases explícito le gana; `set({ quality })` vuelve a aplicar el
preset):

| | sondas (tope) | rayos | atlas irr. / dist. | sondas por cuadro | histéresis | presupuesto |
|---|---|---|---|---|---|---|
| `baja` | 512 | 64 | 6 / 14 | todas | 0,96 | 3 ms |
| `media` | 1 536 | 128 | 8 / 16 | todas | 0,97 | 4 ms |
| `alta` | 3 456 | 192 | 12 / 24 | 1 152 | 0,97 | 6 ms |
| `ultra` | 6 912 | 256 | 16 / 32 | 1 152 | 0,975 | 10 ms |

Las sondas se reparten sobre `bounds` con celdas lo más cúbicas posible hasta el tope
(`maxProbes`); `resolution` (por eje o distancia entre sondas) lo pisa. **Presupuesto**
(`budgetMs`, null para apagarlo): cada 8 cuadros se compara el promedio del timer query con el
presupuesto y se mueven las sondas por cuadro (proporcional, entre ×0,7 y ×1,25, de a 32, banda
muerta de ±7 %; arranca en 256). La textura de rayos tiene lugar para todas, así que cambiar las
sondas por cuadro es cambiar el viewport. El empujón de convergencia (cuando cambia el sol o una
lámpara) dura `convergence.frames` **vueltas** de la grilla, no cuadros: con pocas sondas por
cuadro sigue convergiendo rápido.

Sin `quality` quedan la grilla, los rayos y los atlas de 0.1 (16×6×16, 128 rayos, todas por
cuadro), pero la reubicación y la clasificación vienen prendidas (`relocation: false,
classification: false` para el comportamiento de 0.1). El contacto viene apagado.

Con presupuesto chico en una escena grande, el empujón de convergencia dura muchos cuadros (villa
ultra: 30 vueltas × 105 cuadros por vuelta) con la histéresis más baja: un poco más de ruido
durante esos segundos.

### Contacto y composer

El término vive adentro de los materiales, así que anda con cualquier composer (no hace falta un
`Pass`). Tres maneras:

- `contact: true` (o `{ radius, intensity, samples, scale, multiBounce }`): lo calcula el motor en
  `update(dt, camera)`. Sin cámara se apaga y avisa una vez.
- `contact: { source: gtaoPass.gtaoMap }`: la app ya tiene AO (el `GTAOPass` de three, el del render
  engine): se lee `.r` y modula solo la indirecta. Ojo: el GTAO del composer se calcula después de
  dibujar, así que va **un cuadro atrasado**; y si además lo mezcla sobre la imagen
  (`blendIntensity` > 0) oscurece dos veces: elegí uno (`gtaoPass.blendIntensity = 0`, o
  `contact: false`).
- `gi.contact.texture`: el AO del motor (r = AO, g = profundidad de vista, media resolución) para
  que la app lo use donde quiera.

Se dibuja con `gl_FragCoord / tamaño del dibujo`: si la app dibuja a un render target de otro
tamaño que el canvas, el contacto no coincide.

## API

`createGI(opciones)` →

| | |
|---|---|
| `update(dt, camera?)` | un cuadro de GI (antes de `renderer.render`); con la cámara, también el contacto |
| `apply(materialOObjeto)` | parcha uno o todos los `MeshStandardMaterial`/`MeshPhysicalMaterial` |
| `setSun(dir, color, intensity)` / `followLight(dirLight)` | el sol |
| `setSky(top, bottom, intensity)` / `setEnvMap(tex, intensity)` | el cielo (degradé o equirect) |
| `set({ ... })` | opciones en vivo (histéresis, rayos, sondas por cuadro, intensidad, bias, `feedback`…; cambiar la grilla la rearma) |
| `rebuild()` | vuelve a juntar la geometría estática y dinámica y arma la grilla |
| `reset()` | olvidar lo acumulado |
| `debug(on, { states })` | dibuja las sondas (esferitas con su irradiancia); con `states` (por defecto) las apagadas van chiquitas (gris: vacías; bordó: adentro de algo) y las reubicadas con un casquete magenta |
| `convergence()` | lee (sincrónico) luminancia media y cambio medio/máximo por cuadro del atlas |
| `probeStats()` | lee (sincrónico) cuántas sondas prendidas, vacías, adentro de algo y reubicadas |
| `contact.texture` | el AO de contacto del motor |
| `enabled` | prender/apagar (apagada, los materiales vuelven a lo de three) |
| `stats` | `gpuMs` (EXT_disjoint_timer_query_webgl2), `gpuMsAvg`, `contactMs`, `budgetMs`, `probesPerFrame` (el de ahora), `resolution`, `cpuMs`, `refitMs`, triángulos… |
| `uniforms`, `textures`, `grid`, `options` | para mirar adentro |
| `dispose()` | suelta todo y despacha los materiales |

Opciones (`src/options.js`, con validación): `quality`, `maxProbes`, `budgetMs`, `relocation`,
`classification`, `relocationRate` (0,5), `minFrontface` (0,05 del espaciado), `backfaceThreshold`
(0,25), `fixedRays` (32), `contact`, `bounds`, `resolution`, `raysPerProbe` (16–1024),
`probesPerFrame`, `hysteresis`, `distanceHysteresis`, `irradianceResolution` (8),
`distanceResolution` (16), `intensity`, `bias`, `energy` (0,95), `feedback`, `maxDistance`,
`sharpness`, `convergence: { hysteresis, frames, localRadius, localHysteresis }`, `sunThreshold`,
`maxLights`, y `sync: true` (medir con `gl.finish`; sin verificar: en Chrome `gl.finish` no parece
esperar a la GPU, así que confiá en `gpuMs` del timer query).

Qué ve la GI: mallas visibles; no `userData.giIgnore`; no vidrios (`transmission > 0` u
opacidad < 0,5). Albedo = color × promedio del `map` × colores de vértice × (1 − metalness).
`MeshBasicMaterial` y otros no se parchan (pero sí bloquean y rebotan luz).

`src/` es puro (sin three ni DOM) y probado con `node --test`: mapa octaédrico y bordes, grilla y
atlas, Fibonacci y rotaciones, pesos DDGI (trilineal, dirección, Chebyshev, bias), histéresis con
empujón, luz de una esfera, opciones; y en 0.2: presets y grilla por cantidad, presupuesto
(incluida una simulación con atraso), reubicación (sale de una columna, se separa de una pared,
vuelve al centro, no sale del elipsoide), clasificación, rayos fijos, orden de recorrido, AO de
contacto.

## Mediciones 0.2.0 (RTX 3060)

Chrome, WebGL2, timer query, 1400×860. "GPU" es el `update` (trazado + mezclas + reubicación);
mediana de 30 cuadros. Convergencia: girar el sol de golpe (215°/28° → 120°/45°) y contar cuadros
hasta que la luminancia media del atlas queda a 10 % / 5 % del valor final.

**Sala** (132 triángulos estáticos + 1 932 dinámicos):

| preset | grilla | sin presupuesto: sondas/cuadro → GPU | con presupuesto: sondas/cuadro → GPU | convergencia 90 % / 95 % (con presupuesto) |
|---|---|---|---|---|
| baja | 12×4×9 = 432 | 432 → 3,0 ms | 352 → 2,7 ms (3) | 8 / 43 cuadros (0,13 / 0,72 s) |
| media | 17×6×13 = 1 326 | 1 326 → 8,4 ms | 288–416 → 4,1 ms (4) | 37 / 45 (0,62 / 0,75 s) |
| alta | 23×8×17 = 3 128 | 1 152 → 11,6 ms | 480–512 → 5,8 ms (6) | 49 / 61 (0,82 / 1,0 s) |
| ultra | 29×11×21 = 6 699 | 1 152 → 20,4 ms | 256 → 9,6 ms (10) | 179 / 221 (3,0 / 3,7 s) |

**Villa** (44 370 triángulos estáticos, specular-glossiness leído con el plugin del ejemplo):

| preset | grilla | sin presupuesto | con presupuesto | convergencia 90 % / 95 % (con presupuesto) |
|---|---|---|---|---|
| baja | 12×3×12 = 432 | 432 → 12,2 ms | 32 → 3,1 ms (3) | 62 / 77 cuadros (1,0 / 1,3 s) |
| media | 17×5×17 = 1 445 | 1 445 → 58 ms | 64 → 4,1–4,8 ms (4) | 164 / 219 (2,7 / 3,7 s) |
| alta | 23×6×23 = 3 174 | 1 152 → 69 ms | 64 → 6,2 ms (6) | 266 / 335 (4,4 / 5,6 s) |
| ultra | 29×8×29 = 6 728 | 1 152 → 95 ms | 64 → 10,4 ms (10) | 414 / 485 (6,9 / 8,1 s) |

- **Presupuesto**: llega al objetivo ±0,5 ms. Antes del orden disperso, con tandas contiguas, el
  mismo número de sondas costaba de 4 a 20 ms según la zona de la villa y el control oscilaba.
  Con cargas muy chicas la GPU baja el reloj: hay un piso de ~3 ms aunque se actualice 1 sonda.
- **Empujón por vueltas**: en la villa con presupuesto, 90 % pasó de 6,5 s a 1,0 s (baja) y de
  7,8 s a 2,7 s (media).
- **Reubicación** (sala con `bounds: 'auto'` y grilla 21×9×16: los planos de sondas caen en el piso,
  el techo y las paredes; 702 sondas adentro de algo). Error contra una grilla densa de referencia
  (40×15×30, 256 rayos, sondas que nunca caen en la geometría), en píxeles cuyo pasa-altos difiere
  más de 4 niveles ("manchas"): **como 0.1: 150 500 → reubicando y clasificando: 37 300 (−75 %)**,
  igual que una grilla que no toca la geometría (16×6×12 metida 5 cm: 37 500). Solo clasificar:
  49 600; solo reubicar: 52 000. Quedan 14 adentro (no entran en 0,45 × celda). Capturas:
  `sala-auto21-sin-reubicacion-como-0.1.png` / `sala-auto21-con-reubicacion.png`.
  Con sondas que no tocan nada (la sala con sus bounds metidos 5 cm) reubicar no cambia nada con
  `minFrontface` 0,05; con 0,1–0,2 empeoraba (+25 % de manchas), por eso el valor por defecto.
- **Clasificación**: en la sala media, 214 de 1 326 vacías; en la villa ultra, 2 731 de 6 728
  (tiran 32 rayos en vez de 256).
- **Contacto**: pase 0,08–0,16 ms (sala y villa; normales a media resolución + AO 12 muestras + 2
  blur) + ~0,05 ms en los materiales (render de la sala 1,06 → 1,11 ms). Total ≈ 0,2 ms.
- **Comparar con 0.1** en el ejemplo duplica el costo mientras está prendido (traza las dos).

## Mediciones 0.1.0 (RTX 3060, Chrome, WebGL2, timer query de GPU)

GPU por cuadro de `update` (trazado + mezcla), sala de ejemplo (132 triángulos estáticos + 1 932
dinámicos), todas las sondas por cuadro:

| sondas | 32 rayos | 64 | 128 | 256 |
|---|---|---|---|---|
| 192 (8×4×6) | 0,5 ms | 1,0 | 1,8 | 3,1 |
| 1 152 (16×6×12) | 2,5 | 4,2 | 5,3 | 7,4 |
| 3 456 (24×8×18) | 3,1 | 5,7 | 10,6 | 20,8 |
| 7 680 (32×10×24) | 6,5 | 12,1 | 23,2 | 44,7 |

7 680 sondas × 128 rayos con `probesPerFrame` 256: 1,5 ms; 1 024: 3,7 ms. (Con cargas chicas la GPU
baja el reloj: los números de abajo de la tabla no escalan lineal.)

- Dinámicos: sin ellos 4,2 ms, con ellos 5,2 ms (1 152 × 128). Refit + subida: mediana 0,2 ms
  (1 932 tri), 0,9 ms (≈10 000 tri).
- Convergencia al mover el sol de golpe (1 152 sondas, todas por cuadro, 60 fps): con histéresis
  0,97 y el empujón por defecto, 90 % en 16 cuadros (0,27 s) y 95 % en 34 (0,57 s); **sin** empujón,
  121 y 157 cuadros (2–2,6 s). Histéresis 0,9: 95 % en 19 cuadros; 0,99: 95 % en 109.
- Arrastrar la lámpara: la grilla se asienta ~30 cuadros (≈0,5 s) después de soltarla.
- Fugas: lámpara adentro de noche, cara de afuera de la pared del fondo con sondas de los dos
  lados: luminancia de pantalla 2,1 sin GI, 5,2 con GI y Chebyshev, 8,7 sin Chebyshev (la fuga
  baja ~55 %; lo que queda viene de la ventana de al lado).
- Villa (44 454 triángulos, 4 608 sondas 24×8×24): todas por cuadro ≈150 ms (no va);
  `probesPerFrame: 1024` → 17–35 ms; 512 → 17 ms. El BVH grande hace cada rayo ~10× más caro que
  en la sala.
  Se ve toda blanca: usa `KHR_materials_pbrSpecularGlossiness` y el `GLTFLoader` pelado no lee su
  `diffuse`, así que el albedo queda 1 (en 0.2 el ejemplo trae el plugin que lo lee).

## Comparación con la grilla horneada del render engine

| | render engine (`LightProbeGridWebGL`) | este (DDGI) |
|---|---|---|
| captura | 6 caras de cubo por sonda (rasterizado), de a N por cuadro | rayos en la GPU contra un BVH, todas o N por cuadro |
| guarda | armónicos esféricos L2 | irradiancia octaédrica 8×8 + distancia media/media² 16×16 |
| fugas | sin control de visibilidad (la luz pasa paredes finas) | Chebyshev con la distancia |
| cambios | re-hornear (segundos con miles de sondas) | 0,3–0,6 s, en vivo |
| rebotes | pasadas extra por toda la grilla | infinitos por realimentación |
| dinámicos | no | tiñen y tapan (BVH aparte con refit); lámparas emisivas |
| costo | caro al hornear, gratis después | 2–10 ms de GPU por cuadro, siempre |
| materiales | los de three tal cual (rasteriza la escena real) | albedo promedio por material, normal de cara |

## Limitaciones

- WebGL2 y fragment shaders: sin RTX ni compute. El trazado es caro con escenas grandes (ver la
  villa): usá `budgetMs`. Con presupuesto chico en escenas grandes la grilla tarda segundos en
  asentarse (villa ultra: ~7 s al 90 %).
- Las mezclas recorren todo el atlas cada cuadro (las sondas que no tocan copian): es parte del
  piso de costo.
- Solo difuso: los reflejos siguen siendo del `envMap` de three.
- La luz directa sobre lo que se ve la pone three; la grilla no hace sombras nítidas de las
  lámparas (es luz de baja frecuencia, del tamaño de una celda).
- Reubicación: una sonda no sale de 0,45 × su celda; si el sólido es más grueso (una columna del
  ancho de una celda) queda adentro y apagada, y el punto se arregla con las otras 7 (en la sala
  media quedan 5–6). Las caras de doble faz no cuentan como "de atrás": una sonda adentro de una
  malla de doble faz no se detecta. Con ciertas alineaciones de la grilla quedan manchas chicas en
  forma de moño en las esquinas de ventanas (de Chebyshev, también en 0.1).
- Clasificación: "vacía" = ninguna superficie a menos de la diagonal de la celda vista con 32
  rayos; un objeto muy fino cerca puede no verse (pesa poco pero no cero).
- Contacto: AO en pantalla (lo que no se ve no ocluye; bordes de la pantalla); radio fijo en el
  mundo. Es solo AO: no agrega color rebotado de corto alcance (SSIL).
- Ruido temporal con histéresis baja o pocos rayos; histéresis alta = estela al mover cosas.
- Albedo promedio por material (no por texel), normal de cara.
- Los emisivos chicos sin `giLight` hacen ruido.
- Modelos con specular-glossiness: hace falta un loader que lo entienda (o convertirlos) para tener
  albedo.

## Próximos pasos

- **SDF global** (o un *voxel/surface cache* como Lumen) para trazar más barato que el BVH de
  triángulos en escenas grandes.
- Mezclar solo los cuadraditos de las sondas que se actualizaron (quads instanciados) para bajar el
  piso de costo; priorizar las sondas cerca de la cámara en el presupuesto.
- SSIL (color rebotado de corto alcance en pantalla), sondas en cascada alrededor de la cámara,
  especular aproximado desde la grilla.

## Ejemplo

`examples/index.html` (servir la raíz del repo: `python3 -m http.server`): sala tipo Cornell
(piso rojo, pared verde, ventana, puerta, columna), caja amarilla y lámpara arrastrables, esfera
que se mueve sola, sol con sliders (o animado, o noche), GI sí/no, sondas (con estados), rebotes,
Chebyshev, histéresis, rayos y sondas por cuadro, ms y tiempo de asentamiento en pantalla.
En 0.2: **calidad** (baja/media/alta/ultra), **presupuesto** en ms, **reubicar** y **clasificar**,
**contacto** y su radio, y **comparar con 0.1**: pantalla partida (izquierda 0.1, derecha 0.2) o
alternar con la tecla V. El lado 0.1 es este motor con la configuración de 0.1 (16×6×12, 128
rayos, sin reubicar, sin clasificar, sin contacto) y se le prestan sus texturas y uniformes a los
mismos materiales, no los shaders del tag v0.1.0.
`?glb=ruta.glb` carga un modelo (con un plugin que lee `KHR_materials_pbrSpecularGlossiness`,
copiado de decoracion-web), `?q=alta`, `?budget=6` (0 = sin), `?contact=0`, `?reloc=0`,
`?cmp=partida|alternar`, `?res=24,8,24`, `?rays=64`, `?ppf=512`, `?sync`.

## Licencia

MIT. Técnica: Majercik, Guertin, Nowrouzezahrai, McGuire, *Dynamic Diffuse Global Illumination with
Ray-Traced Irradiance Fields*, JCGT 8(2), 2019; Majercik, Müller, Keller, Nowrouzezahrai, McGuire,
*Scaling Probe-Based Real-Time Dynamic Global Illumination for Production*, JCGT 10(2), 2021
(reubicación y clasificación); McGuire et al., *The Alchemy Screen-Space Ambient Obscurance
Algorithm*, HPG 2011; Jimenez et al., *Practical Real-Time Strategies for Accurate Indirect
Occlusion*, 2016 (AO con rebotes).
