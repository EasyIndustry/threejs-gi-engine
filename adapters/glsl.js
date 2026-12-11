// Los shaders de la GI (GLSL ES 3.0, WebGL2). Lo que comparten el trazado de rayos, la mezcla en
// los atlas, la lectura en los materiales y el dibujo de las sondas: el mapa octaédrico, dónde cae
// cada sonda en el atlas y `giIrradiance` (las 8 sondas con pesos DDGI). Las versiones probadas en
// JS de cada cosa están en src/ (octahedral.js, grid.js, weights.js).

/** Uniformes de la grilla y funciones para leerla. Va en todos los shaders que leen la GI. */
export const GI_PARS = /* glsl */`
uniform sampler2D giIrr;
uniform sampler2D giDist;
uniform vec3 giOrigin;
uniform vec3 giSpacing;
uniform ivec3 giRes;
uniform vec4 giIrrAtlas;   // columnas, R, ancho, alto
uniform vec4 giDistAtlas;
uniform float giBias;
uniform float giMaxDist;
uniform float giIntensity;
uniform float giEnabled;

vec2 giSignNotZero( vec2 v ) { return vec2( v.x >= 0.0 ? 1.0 : - 1.0, v.y >= 0.0 ? 1.0 : - 1.0 ); }

vec2 giOctEncode( vec3 n ) {
	vec2 p = n.xy / ( abs( n.x ) + abs( n.y ) + abs( n.z ) );
	return n.z < 0.0 ? ( 1.0 - abs( p.yx ) ) * giSignNotZero( p ) : p;
}

vec3 giOctDecode( vec2 p ) {
	vec3 v = vec3( p, 1.0 - abs( p.x ) - abs( p.y ) );
	if ( v.z < 0.0 ) v.xy = ( 1.0 - abs( v.yx ) ) * giSignNotZero( v.xy );
	return normalize( v );
}

vec2 giAtlasUV( int p, vec3 dir, vec4 atlas ) {
	float tile = atlas.y + 2.0;
	float fp = float( p );
	vec2 o = vec2( mod( fp, atlas.x ), floor( fp / atlas.x ) ) * tile;
	return ( o + 1.0 + ( giOctEncode( dir ) * 0.5 + 0.5 ) * atlas.y ) / atlas.zw;
}

// La irradiancia (sobre π) que llega a un punto P de normal N, vista desde V (dirección del punto
// hacia quien mira): las 8 sondas de la celda con pesos trilineal × dirección × Chebyshev.
vec3 giIrradiance( vec3 P, vec3 N, vec3 V ) {
	vec3 sp = giSpacing;
	float minS = min( sp.x, min( sp.y, sp.z ) );
	vec3 Pb = P + ( 0.2 * N + 0.8 * V ) * ( 0.75 * minS * giBias );
	vec3 rel = ( Pb - giOrigin ) / sp;
	ivec3 base = clamp( ivec3( floor( rel ) ), ivec3( 0 ), giRes - 2 );
	vec3 alpha = clamp( rel - vec3( base ), 0.0, 1.0 );
	vec3 sum = vec3( 0.0 );
	float wsum = 0.0;
	for ( int i = 0; i < 8; i ++ ) {
		ivec3 off = ivec3( i & 1, ( i >> 1 ) & 1, ( i >> 2 ) & 1 );
		ivec3 c = base + off;
		int p = c.x + giRes.x * ( c.y + giRes.y * c.z );
		vec3 pp = giOrigin + vec3( c ) * sp;
		vec3 dirToProbe = normalize( pp - P );
		vec3 tri = mix( 1.0 - alpha, alpha, vec3( off ) );
		float t = ( dot( dirToProbe, N ) + 1.0 ) * 0.5;
		float w = t * t + 0.2;
		vec3 toPoint = Pb - pp;
		float d = length( toPoint );
		vec3 dir = toPoint / max( d, 1e-6 );
		#ifndef GI_NO_CHEBYSHEV
		vec2 m = texture( giDist, giAtlasUV( p, dir, giDistAtlas ) ).rg;
		float dn = d / giMaxDist;
		if ( dn > m.x ) {
			float v = abs( m.x * m.x - m.y );
			float dd = dn - m.x;
			float ch = v / ( v + dd * dd );
			w *= ch * ch * ch;
		}
		#endif
		w = max( w, 1e-6 );
		if ( w < 0.2 ) w *= w * w * 25.0;
		w *= tri.x * tri.y * tri.z;
		sum += w * texture( giIrr, giAtlasUV( p, N, giIrrAtlas ) ).rgb;
		wsum += w;
	}
	vec3 irr = wsum > 0.0 ? sum / wsum : vec3( 0.0 );
	// fuera de la grilla se apaga en una celda
	vec3 lo = giOrigin - sp * 0.5, hi = giOrigin + sp * ( vec3( giRes ) - 0.5 );
	vec3 fuera = max( lo - P, P - hi ) / sp;
	return irr * clamp( 1.0 - max( fuera.x, max( fuera.y, fuera.z ) ), 0.0, 1.0 );
}
`;

/** Lo que se agrega en los materiales estándar, después de `#include <lights_fragment_maps>`. */
export const GI_APPLY = /* glsl */`
#if defined( RE_IndirectDiffuse )
	if ( giEnabled > 0.5 ) {
		vec3 giWP = ( ( vec4( geometryPosition, 1.0 ) - viewMatrix[ 3 ] ) * viewMatrix ).xyz;
		vec3 giWN = normalize( inverseTransformDirection( geometryNormal, viewMatrix ) );
		vec3 giWV = isOrthographic ? normalize( inverseTransformDirection( vec3( 0.0, 0.0, 1.0 ), viewMatrix ) ) : normalize( cameraPosition - giWP );
		irradiance += giIntensity * PI * giIrradiance( giWP, giWN, giWV );
	}
#endif
`;

/** Una dirección de la espiral de Fibonacci esférica (igual que src/sampling.js). */
const FIBONACCI = /* glsl */`
vec3 giFibonacci( int i, int n ) {
	float phi = 6.283185307179586 * fract( float( i ) * 0.6180339887498949 );
	float cosT = 1.0 - ( 2.0 * float( i ) + 1.0 ) / float( n );
	float sinT = sqrt( max( 0.0, 1.0 - cosT * cosT ) );
	return vec3( cos( phi ) * sinT, sin( phi ) * sinT, cosT );
}
`;

const VERT = /* glsl */`void main() { gl_Position = vec4( position.xy, 0.0, 1.0 ); }`;
export const FULLSCREEN_VERT = VERT;

/**
 * El trazado: cada píxel es (rayo, sonda). Columnas 0..rayos-1: un rayo en la dirección de
 * Fibonacci girada; sale (radiancia, distancia). Columnas siguientes: visibilidad de cada luz
 * emisiva analítica desde la sonda (un rayo de sombra a un punto al azar de la esfera).
 * @param {{ shaderStructs: string, shaderIntersectFunction: string }} bvh
 * @param {number} maxLights
 */
export function traceFragment({ shaderStructs, shaderIntersectFunction }, maxLights) {
	return /* glsl */`
precision highp float;
precision highp int;
precision highp usampler2D;
#define MAX_LIGHTS ${Math.max(1, maxLights)}
${shaderStructs}
${shaderIntersectFunction}
${GI_PARS}
${FIBONACCI}
uniform BVH bvhS;
uniform BVH bvhD;
uniform sampler2D albedoS;
uniform sampler2D emissiveS;
uniform sampler2D albedoD;
uniform sampler2D emissiveD;
uniform mat3 giRotation;
uniform int giRays;
uniform int giOffset;
uniform int giTotal;
uniform vec3 sunDir;
uniform vec3 sunColor;
uniform vec3 skyTop;
uniform vec3 skyBottom;
uniform sampler2D skyMap;
uniform float useSkyMap;
uniform float giFeedback;
uniform float giEnergy;
uniform float giEps;
uniform float giSeed;
uniform int numLights;
uniform vec4 lightPos[ MAX_LIGHTS ];   // xyz centro, w radio
uniform vec3 lightRad[ MAX_LIGHTS ];   // radiancia
out vec4 giOut;

float giHash( vec2 p ) { return fract( sin( dot( p, vec2( 12.9898, 78.233 ) ) + giSeed ) * 43758.5453 ); }

vec3 giSky( vec3 d ) {
	if ( useSkyMap > 0.5 ) {
		vec2 uv = vec2( atan( d.z, d.x ) * 0.15915494309189535 + 0.5, asin( clamp( d.y, - 1.0, 1.0 ) ) * 0.3183098861837907 + 0.5 );
		return textureLod( skyMap, uv, 0.0 ).rgb * skyTop;
	}
	return mix( skyBottom, skyTop, clamp( d.y * 0.5 + 0.5, 0.0, 1.0 ) );
}

// el impacto más cercano entre la geometría estática y la dinámica
bool giTrace( vec3 ro, vec3 rd, out float t, out vec3 n, out vec4 albedo, out vec3 emissive, out float side ) {
	uvec4 fi; vec3 fn; vec3 bc; float sd; float dist;
	t = 1e30;
	bool hit = false;
	if ( bvhIntersectFirstHit( bvhS, ro, rd, fi, fn, bc, sd, dist ) && dist > 0.0 ) {
		hit = true; t = dist; n = fn; side = sd;
		albedo = textureSampleBarycoord( albedoS, bc, fi.xyz );
		emissive = textureSampleBarycoord( emissiveS, bc, fi.xyz ).rgb;
	}
	uvec4 fi2; vec3 fn2; vec3 bc2; float sd2; float dist2;
	if ( bvhIntersectFirstHit( bvhD, ro, rd, fi2, fn2, bc2, sd2, dist2 ) && dist2 > 0.0 && dist2 < t ) {
		hit = true; t = dist2; n = fn2; side = sd2;
		albedo = textureSampleBarycoord( albedoD, bc2, fi2.xyz );
		emissive = textureSampleBarycoord( emissiveD, bc2, fi2.xyz ).rgb;
	}
	return hit;
}

bool giOccluded( vec3 ro, vec3 rd, float tMax ) {
	uvec4 fi; vec3 fn; vec3 bc; float sd; float dist;
	if ( bvhIntersectFirstHit( bvhS, ro, rd, fi, fn, bc, sd, dist ) && dist < tMax ) return true;
	if ( bvhIntersectFirstHit( bvhD, ro, rd, fi, fn, bc, sd, dist ) && dist < tMax ) return true;
	return false;
}

float giSphereOmega( float r, float d ) {
	float s = min( 1.0, ( r * r ) / max( d * d, 1e-12 ) );
	return 6.283185307179586 * ( 1.0 - sqrt( 1.0 - s ) );
}

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	int p = ( giOffset + px.y ) % giTotal;
	ivec3 c = ivec3( p % giRes.x, ( p / giRes.x ) % giRes.y, p / ( giRes.x * giRes.y ) );
	vec3 origin = giOrigin + vec3( c ) * giSpacing;

	if ( px.x >= giRays ) {
		// visibilidad de la luz j desde la sonda
		int j = px.x - giRays;
		float vis = 0.0;
		if ( j < numLights ) {
			vec4 L = lightPos[ j ];
			float u = giHash( vec2( px ) ), v = giHash( vec2( px ) + 17.3 );
			float z = u * 2.0 - 1.0, a = v * 6.283185307179586;
			vec3 jit = vec3( sqrt( 1.0 - z * z ) * cos( a ), z, sqrt( 1.0 - z * z ) * sin( a ) ) * L.w * 0.7;
			vec3 to = L.xyz + jit - origin;
			float d = length( L.xyz - origin );
			vis = d <= L.w ? 1.0 : ( giOccluded( origin, normalize( to ), d - L.w * 1.05 ) ? 0.0 : 1.0 );
		}
		giOut = vec4( vis, 0.0, 0.0, 1.0 );
		return;
	}

	vec3 rd = normalize( giRotation * giFibonacci( px.x, giRays ) );
	float t; vec3 n; vec4 albedo; vec3 emissive; float side;
	if ( ! giTrace( origin, rd, t, n, albedo, emissive, side ) ) {
		giOut = vec4( giSky( rd ), 1e30 );
		return;
	}
	bool front = side > 0.0 || albedo.a > 0.5;
	if ( ! front ) {
		// la sonda está metida en algo (ve caras de atrás): no aporta luz y "ve" una pared muy cerca
		giOut = vec4( 0.0, 0.0, 0.0, - t * 0.2 );
		return;
	}
	if ( dot( n, rd ) > 0.0 ) n = - n;
	vec3 P = origin + rd * t;
	vec3 Po = P + n * giEps;
	vec3 E = vec3( 0.0 );
	float ndl = dot( n, sunDir );
	if ( ndl > 0.0 && dot( sunColor, vec3( 1.0 ) ) > 0.0 && ! giOccluded( Po, sunDir, 1e30 ) ) E += sunColor * ndl;
	for ( int j = 0; j < MAX_LIGHTS; j ++ ) {
		if ( j >= numLights ) break;
		vec4 L = lightPos[ j ];
		vec3 toL = L.xyz - P;
		float d = length( toL );
		vec3 l = toL / max( d, 1e-6 );
		float nl = dot( n, l );
		if ( nl <= 0.0 || d <= L.w ) continue;
		if ( giOccluded( Po, l, d - L.w * 1.05 ) ) continue;
		E += lightRad[ j ] * giSphereOmega( L.w, d ) * nl;
	}
	vec3 radiance = albedo.rgb * E * 0.3183098861837907 + emissive;
	if ( giFeedback > 0.5 ) radiance += albedo.rgb * giIrradiance( P, n, - rd ) * giEnergy;
	giOut = vec4( radiance, t );
}
`;
}

/** La posición del texel del atlas → (sonda, texel interior del que sale el valor, dirección). */
const ATLAS_TEXEL = /* glsl */`
uniform int giTotal;
uniform int giOffset;
uniform int giCount;
uniform int giRays;
uniform mat3 giRotation;
uniform sampler2D giRaysTex;
uniform sampler2D giPrev;
uniform float giHyst;
uniform float giFirst;
uniform vec4 giChanges[ 8 ];   // xyz centro, w radio: cerca de lo que cambió la histéresis baja
uniform int giNumChanges;
uniform float giLocalHyst;

bool giAtlasTexel( vec4 atlas, out int p, out int row, out vec3 n ) {
	ivec2 px = ivec2( gl_FragCoord.xy );
	int R = int( atlas.y ), tile = R + 2, cols = int( atlas.x );
	ivec2 t = px / tile;
	p = t.x + t.y * cols;
	if ( p >= giTotal ) return false;
	ivec2 l = px - t * tile;
	// el borde copia al interior del otro lado del pliegue (src/octahedral.js borderSource)
	int ult = R + 1;
	bool bx = l.x == 0 || l.x == ult, by = l.y == 0 || l.y == ult;
	if ( bx && by ) l = ivec2( l.x == 0 ? R : 1, l.y == 0 ? R : 1 );
	else if ( by ) l = ivec2( ult - l.x, l.y == 0 ? 1 : R );
	else if ( bx ) l = ivec2( l.x == 0 ? 1 : R, ult - l.y );
	n = giOctDecode( ( ( vec2( l - 1 ) + 0.5 ) / float( R ) ) * 2.0 - 1.0 );
	row = ( p - giOffset + giTotal ) % giTotal;
	return true;
}

float giProbeHyst( int p, float h ) {
	ivec3 c = ivec3( p % giRes.x, ( p / giRes.x ) % giRes.y, p / ( giRes.x * giRes.y ) );
	vec3 pos = giOrigin + vec3( c ) * giSpacing;
	for ( int i = 0; i < 8; i ++ ) {
		if ( i >= giNumChanges ) break;
		if ( distance( pos, giChanges[ i ].xyz ) < giChanges[ i ].w ) h = min( h, giLocalHyst );
	}
	return giFirst > 0.5 ? 0.0 : h;
}
`;

/** La mezcla de la irradiancia: coseno sobre los rayos de la sonda + luces analíticas, con histéresis. */
export function blendIrradianceFragment(maxLights) {
	return /* glsl */`
precision highp float;
precision highp int;
#define MAX_LIGHTS ${Math.max(1, maxLights)}
${GI_PARS}
${FIBONACCI}
${ATLAS_TEXEL}
uniform int numLights;
uniform vec4 lightPos[ MAX_LIGHTS ];
uniform vec3 lightRad[ MAX_LIGHTS ];
out vec4 giOut;

float giSphereOmega( float r, float d ) {
	float s = min( 1.0, ( r * r ) / max( d * d, 1e-12 ) );
	return 6.283185307179586 * ( 1.0 - sqrt( 1.0 - s ) );
}

void main() {
	int p, row; vec3 n;
	if ( ! giAtlasTexel( giIrrAtlas, p, row, n ) ) { giOut = vec4( 0.0 ); return; }
	vec4 prev = texelFetch( giPrev, ivec2( gl_FragCoord.xy ), 0 );
	if ( row >= giCount ) { giOut = prev; return; }
	vec3 sum = vec3( 0.0 );
	float wsum = 0.0;
	for ( int r = 0; r < 1024; r ++ ) {
		if ( r >= giRays ) break;
		vec4 s = texelFetch( giRaysTex, ivec2( r, row ), 0 );
		if ( s.a < 0.0 ) continue; // cara de atrás: no cuenta para la luz
		vec3 dir = giRotation * giFibonacci( r, giRays );
		float w = max( 0.0, dot( n, dir ) );
		sum += w * s.rgb;
		wsum += w;
	}
	vec3 irr = wsum > 1e-4 ? sum / wsum : vec3( 0.0 );
	ivec3 c = ivec3( p % giRes.x, ( p / giRes.x ) % giRes.y, p / ( giRes.x * giRes.y ) );
	vec3 pos = giOrigin + vec3( c ) * giSpacing;
	for ( int j = 0; j < MAX_LIGHTS; j ++ ) {
		if ( j >= numLights ) break;
		float vis = texelFetch( giRaysTex, ivec2( giRays + j, row ), 0 ).r;
		vec3 toL = lightPos[ j ].xyz - pos;
		float d = length( toL );
		irr += lightRad[ j ] * giSphereOmega( lightPos[ j ].w, d ) * max( 0.0, dot( n, toL / max( d, 1e-6 ) ) ) * 0.3183098861837907 * vis;
	}
	float h = giProbeHyst( p, giHyst );
	vec3 res = mix( irr, prev.rgb, h );
	// cuánto cambió (relativo), para saber si ya se asentó
	float l0 = dot( prev.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), l1 = dot( res, vec3( 0.2126, 0.7152, 0.0722 ) );
	giOut = vec4( res, giFirst > 0.5 ? 1.0 : abs( l1 - l0 ) / max( l1, 1e-3 ) );
}
`;
}

/** La mezcla de la distancia: media y media² (normalizadas por giMaxDist) con coseno^sharpness. */
export const BLEND_DISTANCE_FRAGMENT = /* glsl */`
precision highp float;
precision highp int;
${GI_PARS}
${FIBONACCI}
${ATLAS_TEXEL}
uniform float giSharpness;
out vec4 giOut;
void main() {
	int p, row; vec3 n;
	if ( ! giAtlasTexel( giDistAtlas, p, row, n ) ) { giOut = vec4( 1.0, 1.0, 0.0, 1.0 ); return; }
	vec4 prev = texelFetch( giPrev, ivec2( gl_FragCoord.xy ), 0 );
	if ( row >= giCount ) { giOut = prev; return; }
	vec2 sum = vec2( 0.0 );
	float wsum = 0.0;
	for ( int r = 0; r < 1024; r ++ ) {
		if ( r >= giRays ) break;
		float t = texelFetch( giRaysTex, ivec2( r, row ), 0 ).a;
		vec3 dir = giRotation * giFibonacci( r, giRays );
		float w = pow( max( 0.0, dot( n, dir ) ), giSharpness );
		float d = min( abs( t ), giMaxDist ) / giMaxDist;
		sum += w * vec2( d, d * d );
		wsum += w;
	}
	vec2 m = wsum > 1e-6 ? sum / wsum : prev.rg;
	float h = giProbeHyst( p, giHyst );
	giOut = vec4( mix( m, prev.rg, h ), 0.0, 1.0 );
}
`;

/** Junta el atlas de irradiancia en una textura chica: cada píxel, (suma de luminancia, suma del cambio, máx. del cambio, texeles) de su bloque. */
export const REDUCE_FRAGMENT = /* glsl */`
precision highp float;
uniform sampler2D giSrc;
uniform ivec2 giBlock;
out vec4 giOut;
void main() {
	ivec2 o = ivec2( gl_FragCoord.xy ) * giBlock;
	ivec2 size = textureSize( giSrc, 0 );
	vec4 acc = vec4( 0.0 );
	for ( int y = 0; y < 64; y ++ ) {
		if ( y >= giBlock.y ) break;
		for ( int x = 0; x < 64; x ++ ) {
			if ( x >= giBlock.x ) break;
			ivec2 q = o + ivec2( x, y );
			if ( q.x >= size.x || q.y >= size.y ) continue;
			vec4 s = texelFetch( giSrc, q, 0 );
			acc += vec4( dot( s.rgb, vec3( 0.2126, 0.7152, 0.0722 ) ), s.a, 0.0, 1.0 );
			acc.z = max( acc.z, s.a );
		}
	}
	giOut = acc;
}
`;

/** Las sondas como esferitas que muestran su irradiancia por normal (debug). */
export const PROBE_VERT = /* glsl */`
uniform vec3 giOrigin2;
uniform vec3 giSpacing2;
uniform ivec3 giRes2;
uniform float giRadius;
flat out int vProbe;
out vec3 vN;
void main() {
	int p = gl_InstanceID;
	ivec3 c = ivec3( p % giRes2.x, ( p / giRes2.x ) % giRes2.y, p / ( giRes2.x * giRes2.y ) );
	vec3 center = giOrigin2 + vec3( c ) * giSpacing2;
	vProbe = p;
	vN = normal;
	gl_Position = projectionMatrix * viewMatrix * vec4( center + position * giRadius, 1.0 );
}
`;

export const PROBE_FRAG = /* glsl */`
${GI_PARS}
flat in int vProbe;
in vec3 vN;
void main() {
	vec3 e = texture( giIrr, giAtlasUV( vProbe, normalize( vN ), giIrrAtlas ) ).rgb * giIntensity;
	gl_FragColor = vec4( e, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}
`;
