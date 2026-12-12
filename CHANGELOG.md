# Cambios

## 0.2.2

(ver 0.2.1; esta versión reemplaza el arreglo de programas)

## 0.2.1

- Arreglo: al crear otra GI después de soltar una (apagar y prender), los materiales seguían con los uniforms de la vieja (three reusaba el programa por la misma clave). La clave del parche lleva ahora un id por instancia.
- Los materiales leen uniforms compartidos por renderer: una GI nueva reusa el programa (no compila ni acumula programas al apagar y prender).
- Al soltar la GI, si otro parche (p. ej. las sombras en cascada) se encadenó arriba, ya no se le pisa: el de la GI queda inerte.

## 0.2.0 — 2026-12-11

- **Calidad**: `quality: 'baja' | 'media' | 'alta' | 'ultra'` (sondas por cantidad sobre los
  bounds con celdas casi cúbicas, rayos hasta 256, atlas 6/8/12/16 y 14/16/24/32, sondas por cuadro,
  histéresis, presupuesto); lo explícito le gana; `set({ quality })` lo vuelve a aplicar.
  `maxProbes` y `resolution: null`.
- **Presupuesto automático** (`budgetMs`): ajusta `probesPerFrame` con el timer query (promedio
  exponencial, cada 8 cuadros, pasos acotados, banda muerta). La textura de rayos tiene lugar para
  todas (cambiar es mover el viewport). Las sondas se recorren en orden disperso para que cada
  tanda cueste parecido. El empujón de convergencia dura vueltas de grilla, no cuadros.
- **Reubicación y clasificación** de sondas (DDGI 2021): corrimiento y estado por sonda en una
  textura, actualizados con 32 rayos fijos; las apagadas (adentro de algo o sin superficies a
  menos de la diagonal de la celda) tiran solo los fijos y pesan × 0,001 al leer; trazado, mezcla,
  materiales y sondas de debug usan las posiciones reubicadas. `probeStats()`. `debug(on,
  { states })` muestra reubicadas y apagadas.
- **Contacto en pantalla**: AO tipo Alchemy a media resolución con blur bilateral, subida
  bilateral y AO con rebotes en el material, solo sobre la luz indirecta difusa.
  `update(dt, camera)`, `contact: { source }` para usar el AO de la app (GTAO), `contact.texture`,
  `stats.contactMs`.
- Direcciones de los rayos en una textura (una vez por cuadro en la CPU); la mezcla de distancia no
  lee los rayos fuera del cono que pesa.
- Ejemplo: calidad, presupuesto, reubicar/clasificar, contacto, comparar con 0.1 (pantalla partida
  o tecla V), plugin de specular-glossiness para la villa.
- **Al actualizar desde 0.1**: `relocation` y `classification` vienen **prendidas** por defecto
  (`false` para el comportamiento de 0.1); `contact` viene apagado; sin `quality` la grilla, los
  rayos y los atlas quedan como en 0.1. `update(dt)` sigue andando (la cámara es opcional).
- Pruebas puras nuevas: presets, grilla por cantidad, presupuesto (con simulación), reubicación,
  clasificación, rayos fijos, orden de recorrido, AO de contacto.

## 0.1.0 — 2026-12-11

- Primera versión: GI dinámica tipo DDGI (Majercik et al. 2019) en WebGL2.
- Núcleo puro (`src/`): mapa octaédrico con bordes, grilla de sondas y atlas, subconjunto
  rotativo, Fibonacci esférico y rotaciones al azar, pesos DDGI (trilineal, dirección, Chebyshev,
  bias), histéresis con empujón, detección de cambio de luz, luz de una esfera emisiva, opciones
  con validación. Pruebas con `node --test`.
- Adaptador three (`threejs-gi-engine/three`): `createGI` con geometría estática fusionada (albedo
  y emisivo por vértice) en un BVH de three-mesh-bvh, BVH dinámico aparte (`userData.giDynamic`,
  refit al moverse), luces emisivas analíticas (`userData.giLight`), trazado por fragmentos con sol,
  cielo (degradé o equirect) y rebotes infinitos por realimentación, mezcla con histéresis en
  atlas octaédricos HalfFloat (ping-pong), convergencia rápida global (sol/cielo/lámparas) y local
  (cerca de lo que se movió), parche de `MeshStandardMaterial`/`MeshPhysicalMaterial`, sondas de
  debug, timer de GPU y lectura de convergencia.
- Ejemplo: sala tipo Cornell con ventana, puerta y columna; caja y lámpara arrastrables; sol en
  vivo; controles y mediciones en pantalla; `?glb=` para cargar un modelo.
