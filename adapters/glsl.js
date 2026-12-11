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
uniform sampler2D giProbes;   // por sonda: xyz corrimiento (reubicación), w estado (1 prendida, 0,5 vacía, 0 adentro)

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

ivec3 giProbeCoord( int p ) { return ivec3( p % giRes.x, ( p / giRes.x ) % giRes.y, p / ( giRes.x * giRes.y ) ); }
vec4 giProbeData( int p ) { return texelFetch( giProbes, ivec2( p % giRes.x, p / giRes.x ), 0 ); }
// dónde está la sonda: su lugar en la grilla más el corrimiento de la reubicación
vec3 giProbePos( int p ) { return giOrigin + vec3( giProbeCoord( p ) ) * giSpacing + giProbeData( p ).xyz; }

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
		vec4 pd = giProbeData( p );
		vec3 pp = giOrigin + vec3( c ) * sp + pd.xyz;   // la posición reubicada (los pesos trilineales siguen en la grilla)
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
		if ( pd.w < 0.75 ) w *= 1e-3;   // apagada: solo cuenta si las 8 lo están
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

/** El contacto (AO en pantalla) en los materiales: va con GI_PARS en los materiales parchados. */
export const CONTACT_PARS = /* glsl */`
uniform sampler2D giContact;     // r: AO, g: profundidad de vista (lo del motor) o r: AO (de afuera)
uniform vec4 giContactSize;      // xy: tamaño del dibujo, zw: tamaño de la textura de AO
uniform float giContactMode;     // 0 apagado, 1 el del motor (subida bilateral), 2 una textura de afuera
uniform float giContactStrength;
uniform float giContactMB;       // AO con rebotes según el albedo

float giContactAO( float viewZ ) {
	vec2 uv = gl_FragCoord.xy / giContactSize.xy;
	if ( giContactMode > 1.5 ) return texture( giContact, uv ).r;
	// subida bilateral: los 4 texeles de media resolución, pesados por parecido de profundidad
	vec2 tc = uv * giContactSize.zw - 0.5;
	ivec2 b = ivec2( floor( tc ) );
	vec2 f = tc - vec2( b );
	ivec2 hi = ivec2( giContactSize.zw ) - 1;
	float s = 0.0, ws = 0.0;
	for ( int i = 0; i < 4; i ++ ) {
		ivec2 o = ivec2( i & 1, i >> 1 );
		vec2 t = texelFetch( giContact, clamp( b + o, ivec2( 0 ), hi ), 0 ).rg;
		float wb = ( o.x == 1 ? f.x : 1.0 - f.x ) * ( o.y == 1 ? f.y : 1.0 - f.y );
		float dz = abs( t.g - viewZ ) / max( viewZ, 1e-4 );
		float w = wb * ( exp( - dz * dz * 256.0 ) + 1e-4 );
		s += w * t.r; ws += w;
	}
	return ws > 0.0 ? s / ws : 1.0;
}

// Jimenez et al. 2016: la AO con rebotes (src/contact.js multiBounceAO)
vec3 giMultiBounce( float ao, vec3 albedo ) {
	vec3 a = 2.0404 * albedo - 0.3324, b = - 4.7951 * albedo + 0.6417, c = 2.7552 * albedo + 0.6903;
	return max( vec3( ao ), ( ( ao * a + b ) * ao + c ) * ao );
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
		if ( giContactMode > 0.5 && giContactStrength > 0.0 ) {
			// el contacto modula toda la luz indirecta difusa (grilla + ambiente), no la directa
			float giAO = mix( 1.0, giContactAO( - geometryPosition.z ), giContactStrength );
			irradiance *= giContactMB > 0.5 ? giMultiBounce( giAO, material.diffuseColor ) : vec3( giAO );
		}
	}
#endif
`;

/** El orden en que se recorren las sondas (src/grid.js probeOrder), en dos texturas de 4096 de ancho. */
const ORDER = /* glsl */`
uniform sampler2D giOrder;     // k → sonda
uniform sampler2D giOrderInv;  // sonda → k
int giOrderAt( int k ) { return int( texelFetch( giOrder, ivec2( k % 4096, k / 4096 ), 0 ).r ); }
int giOrderOf( int p ) { return int( texelFetch( giOrderInv, ivec2( p % 4096, p / 4096 ), 0 ).r ); }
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
uniform BVH bvhS;
uniform BVH bvhD;
uniform sampler2D albedoS;
uniform sampler2D emissiveS;
uniform sampler2D albedoD;
uniform sampler2D emissiveD;
uniform sampler2D giDirs;   // la dirección (girada) de cada rayo de este cuadro
uniform int giRays;
uniform int giOffset;
uniform int giTotal;
${ORDER}
uniform int giFixed;   // los primeros giFixed rayos no giran; las sondas apagadas (si se clasifica) tiran solo esos
uniform float giClassifyOn;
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
	int p = giOrderAt( ( giOffset + px.y ) % giTotal );
	vec4 pd = giProbeData( p );
	vec3 origin = giOrigin + vec3( giProbeCoord( p ) ) * giSpacing + pd.xyz;
	if ( giClassifyOn > 0.5 && pd.w < 0.75 && px.x < giRays && px.x >= giFixed ) {
		// sonda apagada: este rayo no se traza (r < 0 lo marca para la mezcla y la reubicación)
		giOut = vec4( - 1.0, 0.0, 0.0, 1e30 );
		return;
	}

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

	vec3 rd = texelFetch( giDirs, ivec2( px.x, 0 ), 0 ).xyz;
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
uniform sampler2D giDirs;
uniform sampler2D giRaysTex;
uniform sampler2D giPrev;
${ORDER}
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
	row = ( giOrderOf( p ) - giOffset + giTotal ) % giTotal;
	return true;
}

float giProbeHyst( int p, float h ) {
	vec3 pos = giProbePos( p );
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
		vec3 dir = texelFetch( giDirs, ivec2( r, 0 ), 0 ).xyz;
		float w = dot( n, dir );
		if ( w <= 0.0 ) continue;
		vec4 s = texelFetch( giRaysTex, ivec2( r, row ), 0 );
		if ( s.a < 0.0 || s.r < 0.0 ) continue; // cara de atrás o rayo no trazado: no cuenta
		sum += w * s.rgb;
		wsum += w;
	}
	vec3 irr = wsum > 1e-4 ? sum / wsum : vec3( 0.0 );
	vec3 pos = giProbePos( p );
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
${ATLAS_TEXEL}
uniform float giSharpness;
uniform float giDistCos;   // por debajo de este coseno el peso cos^sharpness es despreciable: ni se lee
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
		vec3 dir = texelFetch( giDirs, ivec2( r, 0 ), 0 ).xyz;
		float cs = dot( n, dir );
		if ( cs < giDistCos ) continue;
		vec4 s = texelFetch( giRaysTex, ivec2( r, row ), 0 );
		if ( s.r < 0.0 ) continue;
		float t = s.a;
		float w = pow( cs, giSharpness );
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
${GI_PARS}
uniform float giRadius;
flat out int vProbe;
flat out float vState;
flat out float vMoved;
out vec3 vN;
void main() {
	int p = gl_InstanceID;
	vec4 pd = giProbeData( p );
	vec3 center = giOrigin + vec3( giProbeCoord( p ) ) * giSpacing + pd.xyz;
	float minS = min( giSpacing.x, min( giSpacing.y, giSpacing.z ) );
	vProbe = p;
	vState = pd.w;
	vMoved = length( pd.xyz ) > 0.02 * minS ? 1.0 : 0.0;
	vN = normal;
	float r = giRadius * ( pd.w < 0.75 ? 0.5 : 1.0 );
	gl_Position = projectionMatrix * viewMatrix * vec4( center + position * r, 1.0 );
}
`;

export const PROBE_FRAG = /* glsl */`
${GI_PARS}
uniform float giDebugStates;
flat in int vProbe;
flat in float vState;
flat in float vMoved;
in vec3 vN;
void main() {
	vec3 e = texture( giIrr, giAtlasUV( vProbe, normalize( vN ), giIrrAtlas ) ).rgb * giIntensity;
	if ( giDebugStates > 0.5 ) {
		// apagadas: chiquitas, gris (vacía) o bordó (adentro de algo); reubicadas: casquete magenta abajo
		if ( vState < 0.25 ) e = vec3( 0.25, 0.02, 0.02 );
		else if ( vState < 0.75 ) e = vec3( 0.06 );
		else if ( vMoved > 0.5 && vN.y < - 0.2 ) e = vec3( 1.0, 0.0, 0.8 );
	}
	gl_FragColor = vec4( e, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
}
`;

/**
 * Reubicación y clasificación (src/relocation.js es la referencia probada): por cada sonda que se
 * trazó este cuadro, con sus rayos, el corrimiento nuevo (xyz) y el estado (w). Las demás copian.
 * La textura es de nx × (ny·nz) texeles.
 */
export const PROBE_UPDATE_FRAGMENT = /* glsl */`
precision highp float;
precision highp int;
${GI_PARS}
uniform int giTotal;
uniform int giOffset;
uniform int giCount;
uniform int giRays;
uniform sampler2D giDirs;
uniform sampler2D giRaysTex;
uniform sampler2D giPrevProbes;
${ORDER}
uniform int giFixed;
uniform float giRelocate;
uniform float giClassify;
uniform float giMinFront;     // unidades de la escena
uniform float giBackThr;
uniform float giRate;
out vec4 giOut;

void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	int p = px.x + px.y * giRes.x;
	vec4 prev = texelFetch( giPrevProbes, px, 0 );
	if ( p >= giTotal ) { giOut = prev; return; }
	int row = ( giOrderOf( p ) - giOffset + giTotal ) % giTotal;
	if ( row >= giCount ) { giOut = prev; return; }
	int n = 0, back = 0;
	float cbT = 1e30, cfT = 1e30, ffT = - 1.0;
	vec3 cbD = vec3( 0.0 ), cfD = vec3( 0.0 ), ffD = vec3( 0.0 );
	bool near = false;
	// solo los rayos fijos (siempre las mismas direcciones): así la sonda llega a un lugar y se queda
	for ( int r = 0; r < 512; r ++ ) {
		if ( r >= giFixed ) break;
		vec4 s = texelFetch( giRaysTex, ivec2( r, row ), 0 );
		if ( s.r < 0.0 ) continue;   // no trazado
		vec3 dir = texelFetch( giDirs, ivec2( r, 0 ), 0 ).xyz;
		n ++;
		if ( s.a < 0.0 ) {
			back ++;
			float t = - s.a * 5.0;   // el trazado guarda -t·0,2 en las caras de atrás
			if ( t < cbT ) { cbT = t; cbD = dir; }
			continue;
		}
		float t = min( s.a, 1e4 );
		if ( t < cfT ) { cfT = t; cfD = dir; }
		if ( t > ffT ) { ffT = t; ffD = dir; }
		if ( s.a < 1e29 && t <= length( giSpacing ) ) near = true;
	}
	if ( n == 0 ) { giOut = prev; return; }
	float frac = float( back ) / float( n );
	vec3 off = prev.xyz;
	if ( giRelocate > 0.5 ) {
		vec3 full = off;
		if ( frac > giBackThr ) full = off + cbD * ( cbT + giMinFront * 0.5 );
		else if ( cfT < giMinFront ) full = dot( cfD, ffD ) <= 0.5 ? off + ffD * min( ffT, giMinFront ) : off - cfD * ( giMinFront - cfT );
		else {
			float len = length( off );
			if ( len > 0.0 ) full = off - off * ( min( cfT - giMinFront, len ) / len );
		}
		vec3 next = off + ( full - off ) * giRate;
		vec3 nn = next / giSpacing;
		if ( dot( nn, nn ) < 0.2025 ) off = next;
	} else off = vec3( 0.0 );
	float state = 1.0;
	if ( giClassify > 0.5 ) state = frac > giBackThr ? 0.0 : ( near ? 1.0 : 0.5 );
	giOut = vec4( off, state );
}
`;

/** El AO de contacto (Alchemy, src/contact.js) a media resolución desde normales y profundidad. */
export const CONTACT_AO_FRAGMENT = /* glsl */`
precision highp float;
uniform sampler2D tNormal;
uniform sampler2D tDepth;
uniform mat4 projInv;
uniform float projY;
uniform vec2 size;
uniform float radius;
uniform float intensity;
uniform int samples;
uniform float frameJitter;
out vec4 giOut;

vec3 viewPos( vec2 uv, float d ) {
	vec4 v = projInv * vec4( vec3( uv, d ) * 2.0 - 1.0, 1.0 );
	return v.xyz / v.w;
}

void main() {
	vec2 uv = gl_FragCoord.xy / size;
	float d = texelFetch( tDepth, ivec2( gl_FragCoord.xy ), 0 ).r;
	if ( d >= 1.0 ) { giOut = vec4( 1.0, 1e6, 0.0, 1.0 ); return; }
	vec3 P = viewPos( uv, d );
	vec3 N = normalize( texelFetch( tNormal, ivec2( gl_FragCoord.xy ), 0 ).rgb * 2.0 - 1.0 );
	float z = - P.z;
	float rpx = radius * projY * size.y * 0.5 / max( z, 1e-6 );
	if ( rpx < 1.0 ) { giOut = vec4( 1.0, z, 0.0, 1.0 ); return; }
	rpx = min( rpx, size.y * 0.25 );
	// ruido por píxel (interleaved gradient noise): el blur lo limpia
	float ang = 6.283185307 * fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) + frameJitter );
	float sum = 0.0;
	for ( int k = 0; k < 64; k ++ ) {
		if ( k >= samples ) break;
		float rr = ( float( k ) + 0.5 ) / float( samples );
		float a = ang + 6.283185307 * 7.0 * rr;
		vec2 suv = uv + vec2( cos( a ), sin( a ) ) * rr * rpx / size;
		if ( any( lessThan( suv, vec2( 0.0 ) ) ) || any( greaterThan( suv, vec2( 1.0 ) ) ) ) continue;
		float sd = texture( tDepth, suv ).r;
		if ( sd >= 1.0 ) continue;
		vec3 v = viewPos( suv, sd ) - P;
		float vv = dot( v, v );
		float fall = max( 0.0, 1.0 - vv / ( radius * radius ) );
		sum += max( 0.0, dot( v, N ) - 0.002 * z ) / ( vv + 0.01 * radius * radius ) * fall;
	}
	float ao = clamp( 1.0 - 2.0 * sum * radius * intensity * 0.6 / float( samples ), 0.0, 1.0 );
	giOut = vec4( ao, z, 0.0, 1.0 );
}
`;

/** Blur bilateral separable (9 muestras, pesadas por profundidad) del AO de contacto. */
export const CONTACT_BLUR_FRAGMENT = /* glsl */`
precision highp float;
uniform sampler2D tAO;
uniform ivec2 dir;
out vec4 giOut;
void main() {
	ivec2 px = ivec2( gl_FragCoord.xy );
	ivec2 hi = textureSize( tAO, 0 ) - 1;
	vec2 c = texelFetch( tAO, px, 0 ).rg;
	float s = 0.0, ws = 0.0;
	for ( int i = - 4; i <= 4; i ++ ) {
		vec2 t = texelFetch( tAO, clamp( px + dir * i, ivec2( 0 ), hi ), 0 ).rg;
		float dz = abs( t.g - c.g ) / max( c.g, 1e-4 );
		float w = exp( - float( i * i ) / 12.0 ) * exp( - dz * dz * 256.0 );
		s += w * t.r; ws += w;
	}
	giOut = vec4( s / ws, c.g, 0.0, 1.0 );
}
`;
