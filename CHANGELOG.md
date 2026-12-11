# Cambios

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
