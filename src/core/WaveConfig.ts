import * as THREE from 'three'

/**
 * 波形單一事實來源(Single Source of Truth)
 * ------------------------------------------------
 * 水面 shader(GPU)與船體浮力(CPU)必須對「同一組」Gerstner 波取樣,
 * 否則船會浮在看不見的水上。因此:
 *   - TypeScript 端:sampleOceanHeight / sampleOceanNormal 供物理、賽道緞帶、AI 使用
 *   - GLSL 端:oceanGLSL() 由同一份 WAVES 資料「產生」著色器程式碼
 * 任何人要改波形,只能改這個檔案的 WAVES 陣列。
 */

export const GRAVITY = 9.81

export interface GerstnerWave {
  /** 波行進方向(會被正規化) */
  dirX: number
  dirZ: number
  /** 振幅(公尺) */
  amplitude: number
  /** 波長(公尺) */
  wavelength: number
  /** 尖度 0~1:越高波峰越尖(賽璐璐水面要有明確的「峰」) */
  steepness: number
  /** 相位偏移,避免波列同步 */
  phase: number
}

/**
 * 波列設計:
 *   1 道低頻主湧浪(給船體大俯仰與跳躍空間)
 *   2 道中頻側湧(打破規律、給水面方向感)
 *   3 道高頻碎浪(表面細節與 sparkle 的載體)
 * 總振幅約 1.9m —— 足以產生浪頭飛躍,但不至於讓賽道無法閱讀。
 */
export const WAVES: GerstnerWave[] = [
  { dirX: 1.0, dirZ: 0.18, amplitude: 0.72, wavelength: 52.0, steepness: 0.62, phase: 0.0 },
  { dirX: 0.68, dirZ: 0.73, amplitude: 0.38, wavelength: 26.0, steepness: 0.55, phase: 1.7 },
  { dirX: -0.24, dirZ: 0.97, amplitude: 0.24, wavelength: 14.5, steepness: 0.5, phase: 4.1 },
  { dirX: 0.88, dirZ: -0.47, amplitude: 0.14, wavelength: 8.2, steepness: 0.45, phase: 2.6 },
  { dirX: -0.7, dirZ: 0.71, amplitude: 0.08, wavelength: 4.6, steepness: 0.4, phase: 5.3 },
  { dirX: 0.33, dirZ: -0.94, amplitude: 0.05, wavelength: 2.8, steepness: 0.35, phase: 3.9 },
]

/** 預先計算好的波參數(k、角頻率、實際尖度係數) */
export interface PackedWave {
  dx: number
  dz: number
  k: number
  omega: number
  amp: number
  /** Q_i = steepness / (k * amp * N):保證所有波疊加後不會自交打結 */
  q: number
  phase: number
}

export const PACKED_WAVES: PackedWave[] = WAVES.map((w) => {
  const len = Math.hypot(w.dirX, w.dirZ)
  const dx = w.dirX / len
  const dz = w.dirZ / len
  const k = (2 * Math.PI) / w.wavelength
  // 深水色散關係:c = sqrt(g/k),omega = k * c = sqrt(g * k)
  const omega = Math.sqrt(GRAVITY * k)
  const q = w.steepness / (k * w.amplitude * WAVES.length)
  return { dx, dz, k, omega, amp: w.amplitude, q, phase: w.phase }
})

/**
 * Gerstner 位移:輸入「靜止平面上的取樣點」(x, z),輸出該點的位移向量。
 * 注意:這不是「(x,z) 處的水面高度」—— Gerstner 波會做水平位移。
 */
export function gerstnerDisplace(x: number, z: number, t: number, out: THREE.Vector3): THREE.Vector3 {
  let dx = 0
  let dy = 0
  let dz = 0
  for (let i = 0; i < PACKED_WAVES.length; i++) {
    const w = PACKED_WAVES[i]
    const theta = w.k * (w.dx * x + w.dz * z) - w.omega * t + w.phase
    const c = Math.cos(theta)
    dx += w.q * w.amp * w.dx * c
    dz += w.q * w.amp * w.dz * c
    dy += w.amp * Math.sin(theta)
  }
  return out.set(dx, dy, dz)
}

const _disp = new THREE.Vector3()

/**
 * 反解世界座標 (x, z) 處的實際水面高度。
 * Gerstner 位移是「參數式」的,因此用定點迭代反推來源取樣點(3 次已足夠收斂)。
 */
export function sampleOceanHeight(x: number, z: number, t: number): number {
  let px = x
  let pz = z
  for (let i = 0; i < 3; i++) {
    gerstnerDisplace(px, pz, t, _disp)
    px = x - _disp.x
    pz = z - _disp.z
  }
  return _disp.y
}

/**
 * 水面法線(中央差分)。eps 取 0.35m:比最短波長(2.8m)小得多,
 * 但大到能濾掉最高頻抖動,給物理一個穩定的法線。
 */
export function sampleOceanNormal(x: number, z: number, t: number, out: THREE.Vector3): THREE.Vector3 {
  const eps = 0.35
  const hL = sampleOceanHeight(x - eps, z, t)
  const hR = sampleOceanHeight(x + eps, z, t)
  const hD = sampleOceanHeight(x, z - eps, t)
  const hU = sampleOceanHeight(x, z + eps, t)
  return out.set(hL - hR, 2 * eps, hD - hU).normalize()
}

/**
 * 產生 GLSL 波形函式 —— 與上方 TypeScript 完全同源。
 * 提供:
 *   gerstnerDisplace(vec2 p, float t) → vec3 位移
 *   gerstnerNormal(vec2 p, float t)   → vec3 解析法線(GPU Gems 公式)
 *   oceanHeightApprox(vec2 p, float t) → float(單次迭代近似,供遠處使用)
 */
export function oceanGLSL(): string {
  const n = PACKED_WAVES.length
  const f = (v: number) => v.toFixed(6)
  const dirK = PACKED_WAVES.map((w) => `vec3(${f(w.dx)}, ${f(w.dz)}, ${f(w.k)})`).join(',\n  ')
  const ampQOm = PACKED_WAVES.map((w) => `vec4(${f(w.amp)}, ${f(w.q)}, ${f(w.omega)}, ${f(w.phase)})`).join(',\n  ')
  return /* glsl */ `
#define WAVE_COUNT ${n}
// 由 WaveConfig.ts 自動產生 —— 不要手改,改 TS 端的 WAVES 陣列
const vec3 WAVE_DIR_K[WAVE_COUNT] = vec3[](
  ${dirK}
);
const vec4 WAVE_AQOP[WAVE_COUNT] = vec4[](
  ${ampQOm}
);

/**
 * 主湧浪(WAVES[0])的相位正弦。
 * 水面著色需要一個「有方向的」純量:六道波疊加後的高度/坡度是各向同性的干涉場,
 * 直接拿去分色帶會變成迷彩斑塊;把主湧浪單獨拉出來,色帶才會順著湧浪拉長成條紋。
 */
float swellSin(vec2 p, float t) {
  vec3 dk = WAVE_DIR_K[0];
  vec4 aq = WAVE_AQOP[0];
  return sin(dk.z * dot(dk.xy, p) - aq.z * t + aq.w);
}
/** 主湧浪的傳播方向(單位向量;直接展開常數,避免 const 初始化用到陣列索引) */
const vec2 SWELL_DIR = vec2(${f(PACKED_WAVES[0].dx)}, ${f(PACKED_WAVES[0].dz)});

vec3 gerstnerDisplace(vec2 p, float t) {
  vec3 d = vec3(0.0);
  for (int i = 0; i < WAVE_COUNT; i++) {
    vec3 dk = WAVE_DIR_K[i];
    vec4 aq = WAVE_AQOP[i];
    float theta = dk.z * dot(dk.xy, p) - aq.z * t + aq.w;
    float c = cos(theta);
    d.xz += aq.y * aq.x * dk.xy * c;
    d.y  += aq.x * sin(theta);
  }
  return d;
}

// GPU Gems 解析法線:N = (-Σ D.x k A cosθ, 1 - Σ Q k A sinθ, -Σ D.z k A cosθ)
vec3 gerstnerNormal(vec2 p, float t) {
  vec3 n = vec3(0.0, 1.0, 0.0);
  for (int i = 0; i < WAVE_COUNT; i++) {
    vec3 dk = WAVE_DIR_K[i];
    vec4 aq = WAVE_AQOP[i];
    float theta = dk.z * dot(dk.xy, p) - aq.z * t + aq.w;
    float wa = dk.z * aq.x;
    n.xz -= dk.xy * wa * cos(theta);
    n.y  -= aq.y * wa * sin(theta);
  }
  return normalize(n);
}
`
}
