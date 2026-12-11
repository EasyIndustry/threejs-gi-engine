# threejs-gi-engine

Iluminación global **dinámica, en tiempo real** para three (WebGL2), al estilo de Lumen pero con
la técnica de **DDGI** (*Dynamic Diffuse Global Illumination*, Majercik et al. 2019,
<https://jcgt.org/published/0008/02/01/>): una grilla de sondas que se actualiza **cada cuadro**
trazando rayos en la GPU (sin RTX: el BVH de [three-mesh-bvh](https://github.com/gkjohnson/three-mesh-bvh)
leído desde un shader de fragmentos). Mover el sol, prender una lámpara emisiva o arrastrar un
objeto cambia la luz rebotada en una fracción de segundo.

Es un experimento aparte del render engine (que hornea una grilla de sondas de forma progresiva):
acá no hay horneado.

```js
import * as THREE from 'three';
import { createGI } from 'threejs-gi-engine/three';

const gi = createGI({
  THREE, renderer, scene,
  sun: dirLight,                       // o { direction: [x, y, z], color, intensity }
  sky: { top: '#5b8fd9', bottom: '#b9a58c', intensity: 1 },   // o envMap: texturaEquirect
  bounds: 'auto',                      // o { min: [x, y, z], max: [x, y, z] }
  resolution: [16, 6, 12],             // sondas por eje, o la distancia entre sondas
  raysPerProbe: 128, probesPerFrame: null,   // null = todas por cuadro
  hysteresis: 0.97, distanceHysteresis: 0.9, intensity: 1, bias: 0.3,
});
gi.apply(scene);                       // parcha los MeshStandard/PhysicalMaterial

// objetos que se mueven y afectan la GI (tiñen, tapan): antes de crearla
caja.userData.giDynamic = true;
// una lámpara: malla emisiva que ilumina el entorno a través de las sondas
lampara.userData.giDynamic = true; lampara.userData.giLight = true;

renderer.setAnimationLoop((t) => {
  gi.update(dt);                       // antes de renderer.render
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
3. **Mezcla**: dos pases sobre atlas octaédricos (HalfFloat, con borde de 1 texel para el
   bilineal): irradiancia (8×8 por sonda, coseno) y distancia media y media² (16×16, coseno^50,
   normalizada por `maxDistance`), con **histéresis**. Ping-pong: se lee el atlas anterior y se
   escribe el otro. Con `probesPerFrame` solo se actualiza un subconjunto rotativo.
4. **Lectura** (`apply`): `onBeforeCompile` (+ `customProgramCacheKey`) agrega a la irradiancia
   indirecta difusa de three la de la grilla: las 8 sondas de la celda con pesos trilineal ×
   dirección × **Chebyshev** con la distancia (para que la luz no pase las paredes), con normal
   bias y view bias. Convive con la luz ambiente (dejala baja: la grilla ya tiene el cielo).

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

## API

`createGI(opciones)` →

| | |
|---|---|
| `update(dt)` | un cuadro de GI (antes de `renderer.render`) |
| `apply(materialOObjeto)` | parcha uno o todos los `MeshStandardMaterial`/`MeshPhysicalMaterial` |
| `setSun(dir, color, intensity)` / `followLight(dirLight)` | el sol |
| `setSky(top, bottom, intensity)` / `setEnvMap(tex, intensity)` | el cielo (degradé o equirect) |
| `set({ ... })` | opciones en vivo (histéresis, rayos, sondas por cuadro, intensidad, bias, `feedback`…; cambiar la grilla la rearma) |
| `rebuild()` | vuelve a juntar la geometría estática y dinámica y arma la grilla |
| `reset()` | olvidar lo acumulado |
| `debug(on)` | dibuja las sondas (esferitas con su irradiancia) |
| `convergence()` | lee (sincrónico) luminancia media y cambio medio/máximo por cuadro del atlas |
| `enabled` | prender/apagar (apagada, los materiales vuelven a lo de three) |
| `stats` | `gpuMs` (EXT_disjoint_timer_query_webgl2), `cpuMs`, `refitMs`, sondas, rayos, triángulos… |
| `uniforms`, `textures`, `grid`, `options` | para mirar adentro |
| `dispose()` | suelta todo y despacha los materiales |

Opciones (`src/options.js`, con validación): `bounds`, `resolution`, `raysPerProbe` (16–1024),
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
empujón, luz de una esfera, opciones.

## Mediciones (RTX 3060, Chrome, WebGL2, timer query de GPU)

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
  `diffuse`, así que el albedo queda 1 (la GI sirve igual para costo y luz del cielo, pero sin color).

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
  villa): usá `probesPerFrame`.
- Solo difuso: los reflejos siguen siendo del `envMap` de three.
- La luz directa sobre lo que se ve la pone three; la grilla no hace sombras nítidas de las
  lámparas (es luz de baja frecuencia, del tamaño de una celda).
- Sondas dentro de paredes: se apagan (caras de atrás), pero no se reubican (DDGI completo las
  mueve o las desactiva). Paredes más finas que una celda pueden fugar un poco.
- Ruido temporal con histéresis baja o pocos rayos; histéresis alta = estela al mover cosas.
- Albedo promedio por material (no por texel), normal de cara.
- Los emisivos chicos sin `giLight` hacen ruido.
- Modelos con specular-glossiness: hace falta un loader que lo entienda (o convertirlos) para tener
  albedo.

## Próximos pasos

- **SDF global** (o un *voxel/surface cache* como Lumen) para trazar más barato que el BVH de
  triángulos en escenas grandes, y reubicación/clasificación de sondas.
- **Pase en pantalla** (*screen-space*): GI de corto alcance y AO en el espacio de la pantalla para
  el detalle fino, con las sondas de respaldo (lo que hace Lumen con *screen traces*).
- Presupuesto automático por ms (ajustar `probesPerFrame` con el timer), sondas en cascada
  alrededor de la cámara, especular aproximado desde la grilla.

## Ejemplo

`examples/index.html` (servir la raíz del repo: `python3 -m http.server`): sala tipo Cornell
(piso rojo, pared verde, ventana, puerta, columna), caja amarilla y lámpara arrastrables, esfera
que se mueve sola, sol con sliders (o animado), GI sí/no, sondas, rebotes, Chebyshev, histéresis,
rayos y sondas por cuadro, ms y tiempo de asentamiento en pantalla. `?glb=ruta.glb` carga un
modelo (pone metalness 0: el `GLTFLoader` pelado no entiende `KHR_materials_pbrSpecularGlossiness`),
`?res=24,8,24`, `?rays=64`, `?ppf=512`, `?sync` (medir con `gl.finish`).

## Licencia

MIT. Técnica: Majercik, Guertin, Nowrouzezahrai, McGuire, *Dynamic Diffuse Global Illumination with
Ray-Traced Irradiance Fields*, JCGT 8(2), 2019.
