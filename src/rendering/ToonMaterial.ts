import * as THREE from 'three'
import { PALETTE, SUN_DIRECTION } from '../core/Palette'

/**
 * 賽璐璐(cel)材質工廠 —— 全遊戲唯一的「打光語言」。
 * 三帶階梯漫反射 + 硬邊帶狀高光 + Fresnel 邊緣光 + 距離霧。
 * 刻意不用 PBR:沒有金屬度、沒有粗糙度、沒有環境貼圖探針。
 *
 * 陰影帶閾值(0.74 / 0.42,half-Lambert 域)是用眼睛調的:
 * 亮帶要佔據受光面的大部分,中間帶是一條窄的「過渡墨帶」,
 * 暗帶只吃到背光面 —— 這是動畫上色師的típica配比,而非物理正確。
 */

export interface ToonMaterialOptions {
  /** 亮部基色 */
  color: THREE.ColorRepresentation
  /** 中間帶顏色(省略時由基色自動推導:降明度、色相偏向藍紫) */
  shadeColor?: THREE.ColorRepresentation
  /** 最暗帶顏色(省略時自動推導) */
  darkColor?: THREE.ColorRepresentation
  /** 邊緣光顏色與強度(strength 0 = 關閉) */
  rimColor?: THREE.ColorRepresentation
  rimStrength?: number
  /** 帶狀高光 */
  specColor?: THREE.ColorRepresentation
  specStrength?: number
  shininess?: number
  /** 自發光(給賽道線、燈等) */
  emissive?: THREE.ColorRepresentation
  emissiveStrength?: number
  /** 使用頂點色調變基色(合併幾何多色零件用) */
  vertexColors?: boolean
  /** 是否受距離霧影響(預設 true) */
  fog?: boolean
  transparent?: boolean
  opacity?: number
}

/**
 * 所有 toon 材質共享的全域 uniform(同一物件參照)。
 * 改一處,全場景同步 —— 太陽方向與霧參數是全域藝術決策。
 */
export const TOON_GLOBALS = {
  uSunDir: { value: SUN_DIRECTION.clone() },
  uHazeColor: { value: new THREE.Color(PALETTE.haze) },
  uFogNear: { value: 150 },
  uFogFar: { value: 950 },
}

/** 動畫式陰影色推導:降明度、增飽和、色相往藍紫方向偏移 */
export function deriveShadeColor(base: THREE.Color, lightnessMul: number, hueShiftAmount: number): THREE.Color {
  const hsl = { h: 0, s: 0, l: 0 }
  base.getHSL(hsl)
  const target = 0.7 // 藍紫色相
  let delta = target - hsl.h
  // 取最短環繞方向
  if (delta > 0.5) delta -= 1
  if (delta < -0.5) delta += 1
  const h = (hsl.h + Math.sign(delta) * Math.min(Math.abs(delta), hueShiftAmount) + 1) % 1
  const s = Math.min(1, hsl.s * 1.12 + 0.04)
  return new THREE.Color().setHSL(h, s, hsl.l * lightnessMul)
}

const VERT = /* glsl */ `
varying vec3 vWorldPos;
varying vec3 vWorldNormal;
#ifdef USE_VCOLOR
  varying vec3 vColorV;
#endif

void main() {
  #ifdef USE_INSTANCING
    mat4 m = modelMatrix * instanceMatrix;
  #else
    mat4 m = modelMatrix;
  #endif
  vec4 wp = m * vec4(position, 1.0);
  vWorldPos = wp.xyz;
  // 假設均勻縮放(專案內所有程序化網格都遵守),直接用 mat3 轉法線
  vWorldNormal = normalize(mat3(m) * normal);
  #ifdef USE_VCOLOR
    vColorV = color;
  #endif
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uShade;
uniform vec3 uDark;
uniform vec3 uSunDir;
uniform vec3 uHazeColor;
uniform float uFogNear;
uniform float uFogFar;
uniform float uOpacity;
#ifdef USE_RIM
  uniform vec3 uRimColor;
  uniform float uRimStrength;
#endif
#ifdef USE_SPEC
  uniform vec3 uSpecColor;
  uniform float uSpecStrength;
  uniform float uShininess;
#endif
#ifdef USE_EMISSIVE
  uniform vec3 uEmissive;
  uniform float uEmissiveStrength;
#endif

varying vec3 vWorldPos;
varying vec3 vWorldNormal;
#ifdef USE_VCOLOR
  varying vec3 vColorV;
#endif

void main() {
  vec3 N = normalize(vWorldNormal);
  // 雙面材質時讓背面也吃光
  if (!gl_FrontFacing) N = -N;
  vec3 V = normalize(cameraPosition - vWorldPos);

  // ── 三帶階梯漫反射(half-Lambert)──
  float ndl = dot(N, uSunDir) * 0.5 + 0.5;
  float w = fwidth(ndl) * 1.4 + 1e-4; // 僅一兩個像素的抗鋸齒,帶的邊仍然是「硬」的
  float litBand = smoothstep(0.74 - w, 0.74 + w, ndl);
  float midBand = smoothstep(0.42 - w, 0.42 + w, ndl);

  vec3 base = uColor;
  vec3 shade = uShade;
  vec3 dark = uDark;
  #ifdef USE_VCOLOR
    base *= vColorV;
    shade *= vColorV;
    dark *= vColorV;
  #endif

  vec3 col = mix(dark, mix(shade, base, litBand), midBand);

  // ── 帶狀高光:硬邊形狀,不做平滑衰減 ──
  #ifdef USE_SPEC
    vec3 H = normalize(uSunDir + V);
    float sp = pow(max(dot(N, H), 0.0), uShininess);
    float sw = fwidth(sp) * 1.5 + 1e-4;
    col += uSpecColor * (smoothstep(0.5 - sw, 0.5 + sw, sp) * uSpecStrength);
  #endif

  // ── Fresnel 邊緣光:讓輪廓從水面上「跳」出來 ──
  #ifdef USE_RIM
    float fres = 1.0 - max(dot(N, V), 0.0);
    float rw = fwidth(fres) * 1.5 + 1e-4;
    float rim = smoothstep(0.60 - rw, 0.60 + rw, fres);
    // 邊緣光偏向受光側,背光側保留一點,像動畫的「反射光」
    float lightSide = 0.35 + 0.65 * clamp(dot(N, uSunDir), 0.0, 1.0);
    col += uRimColor * rim * uRimStrength * lightSide;
  #endif

  #ifdef USE_EMISSIVE
    col += uEmissive * uEmissiveStrength;
  #endif

  // ── 距離霧:遠處融入大氣色,把無限海接到天際線 ──
  #ifdef USE_FOG_TOON
    float dist = distance(cameraPosition, vWorldPos);
    float fogF = smoothstep(uFogNear, uFogFar, dist);
    col = mix(col, uHazeColor, fogF);
  #endif

  gl_FragColor = vec4(col, uOpacity);
}
`

export function makeToonMaterial(opts: ToonMaterialOptions): THREE.ShaderMaterial {
  const base = new THREE.Color(opts.color)
  const shade = opts.shadeColor ? new THREE.Color(opts.shadeColor) : deriveShadeColor(base, 0.62, 0.045)
  const dark = opts.darkColor ? new THREE.Color(opts.darkColor) : deriveShadeColor(base, 0.38, 0.075)

  const defines: Record<string, string> = {}
  const uniforms: Record<string, THREE.IUniform> = {
    uColor: { value: base },
    uShade: { value: shade },
    uDark: { value: dark },
    uOpacity: { value: opts.opacity ?? 1 },
    // 共享全域 uniform:傳同一個物件參照,全場景同步
    uSunDir: TOON_GLOBALS.uSunDir,
    uHazeColor: TOON_GLOBALS.uHazeColor,
    uFogNear: TOON_GLOBALS.uFogNear,
    uFogFar: TOON_GLOBALS.uFogFar,
  }

  if ((opts.rimStrength ?? 0) > 0) {
    defines.USE_RIM = ''
    uniforms.uRimColor = { value: new THREE.Color(opts.rimColor ?? '#EAF6FF') }
    uniforms.uRimStrength = { value: opts.rimStrength ?? 0.5 }
  }
  if ((opts.specStrength ?? 0) > 0) {
    defines.USE_SPEC = ''
    uniforms.uSpecColor = { value: new THREE.Color(opts.specColor ?? '#FFFFFF') }
    uniforms.uSpecStrength = { value: opts.specStrength ?? 0.8 }
    uniforms.uShininess = { value: opts.shininess ?? 42 }
  }
  if (opts.emissive) {
    defines.USE_EMISSIVE = ''
    uniforms.uEmissive = { value: new THREE.Color(opts.emissive) }
    uniforms.uEmissiveStrength = { value: opts.emissiveStrength ?? 1 }
  }
  if (opts.vertexColors) defines.USE_VCOLOR = ''
  if (opts.fog !== false) defines.USE_FOG_TOON = ''

  return new THREE.ShaderMaterial({
    vertexShader: VERT,
    fragmentShader: FRAG,
    uniforms,
    defines,
    vertexColors: opts.vertexColors === true,
    transparent: opts.transparent === true,
  })
}
