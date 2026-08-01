import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from './ToonMaterial'
import type { GameContext } from '../core/Context'

/**
 * 天空(完整版)—— 單一穹頂 shader、單一 draw call。
 * 內容:
 *   - 三段硬邊漸層 + 地平線大氣帶(融入 PALETTE.haze,接上海面距離霧)
 *   - 賽璐璐雲:扁平硬邊剪影(SDF:圓弧頂 + 平底),雲底一條硬陰影帶,
 *     三層(遠/中/高)以不同速度緩慢飄移(ctx.simTime),遠層融入 haze
 *   - 圖形化太陽:硬邊圓盤 + 平塗光暈盤 + 細環 + 8 道放射短線(graphic,非攝影泛光)
 * 雲的配置(方位/高度/尺寸/種子)全部在建構時用 ctx.rng 決定 —— 同種子同天空。
 */

/** 雲的數量(遠層 4 + 中層 4 + 高層 3) */
const CLOUD_COUNT = 11

const SKY_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = normalize(position);
  // 天空跟著相機平移(不旋轉),永遠包住視點
  vec4 mv = viewMatrix * vec4(position + cameraPosition, 1.0);
  gl_Position = projectionMatrix * mv;
}
`

const SKY_FRAG = /* glsl */ `
precision highp float;

uniform vec3 uZenith;
uniform vec3 uHorizon;
uniform vec3 uHazeColor;
uniform vec3 uSunCore;
uniform vec3 uSunGlow;
uniform vec3 uCloud;
uniform vec3 uCloudShade;
uniform vec3 uSunDir;
uniform vec3 uSunRight;   // 太陽局部座標基底(TS 端算好)
uniform vec3 uSunUp;
uniform float uTime;
// 每朵雲兩組參數:
//   A = (方位角, 高度 d.y, 半寬角, 縱橫比)
//   B = (飄移速度 rad/s, 融入 haze 比例, 形狀種子, 陰影帶高)
uniform vec4 uCloudA[${CLOUD_COUNT}];
uniform vec4 uCloudB[${CLOUD_COUNT}];

varying vec3 vDir;

// 無三角函數的廉價 hash(輸入本身已是 rng 種子,只需去相關)
float hash1(float n) { return fract(n * 0.6180339887 + fract(n * 7.31) * 0.371); }

// ── 賽璐璐雲 SDF:平底 + 一排圓弧「隆起」的剪影 ──
// p:雲局部座標(x 半寬歸一 ±1,y 從雲底往上)
float cloudSDF(vec2 p, float seed) {
  // 五個隆起圓:中央最大、往兩側遞減,半徑與位置由種子微調
  float d = 1e5;
  for (int i = 0; i < 5; i++) {
    float fi = float(i);
    float cx = (fi - 2.0) * 0.42 + (hash1(seed + fi * 7.31) - 0.5) * 0.14;
    // 中央高、兩側矮的動畫雲輪廓
    float r = 0.46 - abs(fi - 2.0) * 0.115 + hash1(seed + fi * 3.77) * 0.10;
    float cy = r * 0.62;
    d = min(d, length((p - vec2(cx, cy)) * vec2(1.0, 1.35)) - r);
  }
  // 平底切割:動畫雲標誌性的水平雲底
  d = max(d, -p.y - 0.02);
  return d;
}

void main() {
  vec3 d = normalize(vDir);
  float h = clamp(d.y, 0.0, 1.0);

  // ── 三段硬邊漸層 + 地平線大氣帶 ──
  float b1 = smoothstep(0.02, 0.05, h);
  float b2 = smoothstep(0.18, 0.34, h);
  vec3 col = mix(uHorizon, mix(mix(uHorizon, uZenith, 0.55), uZenith, b2), b1);
  // 最貼海平線的一條 haze 帶:讓遠景霧、海與天空無縫相接
  col = mix(uHazeColor, col, smoothstep(0.004, 0.05, h));

  // ── 圖形化太陽(在雲層之下繪製,雲會遮住太陽)──
  // 太陽局部 2D 座標(小角度近似:|p| ≈ 對太陽的夾角,弧度)
  vec2 sp = vec2(dot(d, uSunRight), dot(d, uSunUp));
  float behindSun = step(0.0, dot(d, uSunDir)); // 背半球不畫
  float sr = length(sp);
  float saa = fwidth(sr) * 1.5 + 1e-5;
  // 內暈帶:全不透明平塗(graphic 色帶,不是半透明泛光)
  float halo = smoothstep(0.058 + saa, 0.058 - saa, sr);
  col = mix(col, uSunGlow, halo * behindSun);
  // 細同心環
  float ring = (1.0 - smoothstep(0.0035, 0.0035 + saa, abs(sr - 0.105))) * behindSun;
  col = mix(col, uSunGlow, ring);
  // 8 道放射短線(radial ticks):落在環外的一小段半徑帶
  float ang = atan(sp.y, sp.x);
  float tick = step(0.86, cos(ang * 8.0));
  float tickBand = smoothstep(0.121, 0.127, sr) * (1.0 - smoothstep(0.163, 0.169, sr));
  col = mix(col, uSunGlow, tick * tickBand * behindSun);
  // 硬邊日盤
  float disc = smoothstep(0.036 + saa, 0.036 - saa, sr) * behindSun;
  col = mix(col, uSunCore, disc);

  // ── 賽璐璐雲(由遠層到高層依序覆蓋)──
  for (int i = 0; i < ${CLOUD_COUNT}; i++) {
    vec4 A = uCloudA[i];
    vec4 B = uCloudB[i];
    float caz = A.x + uTime * B.x; // 緩慢飄移
    float az = atan(d.x, d.z);
    float dAz = mod(az - caz + 3.14159265, 6.2831853) - 3.14159265;
    // 高處雲的方位角壓縮補償
    float squash = sqrt(max(1.0 - A.y * A.y, 0.25));
    vec2 p = vec2(dAz * squash / A.z, (d.y - A.y) / (A.z * A.w));
    // 抗鋸齒寬度「先」用 fwidth(p) 算好,之後才允許分支跳過 ——
    // 若在發散分支內用 fwidth(sd),quad 邊界的未定義導數會畫出包圍盒鬼影線
    vec2 dp = fwidth(p);
    float aa = (dp.x + dp.y) * 0.7 + 1e-4;
    // 粗略包圍圓測試:確定在雲外才跳過(mask 必為 0,安全)
    if (length((p - vec2(0.0, 0.35)) * vec2(1.0, 1.4)) - 1.5 > 0.1) continue;

    float sd = cloudSDF(p, B.z);
    float mask = smoothstep(aa, -aa, sd);

    // 雲底硬陰影帶:貼平底往上一段,邊界同樣只留 fwidth 級過渡
    float baw = dp.y * 1.4 + 1e-4;
    float shadeBand = smoothstep(B.w + baw, B.w - baw, p.y);
    vec3 cCol = mix(uCloud, uCloudShade, shadeBand * 0.9);
    // 遠層融入大氣
    cCol = mix(cCol, uHazeColor, B.y);
    col = mix(col, cCol, mask);
  }

  gl_FragColor = vec4(col, 1.0);
}
`

/** 雲層配置:[數量, 高度下限, 高度上限, 半寬角下限, 半寬角上限, 速度, haze 比例] */
const CLOUD_LAYERS = [
  { n: 4, y0: 0.05, y1: 0.1, s0: 0.1, s1: 0.16, spd: 0.0035, haze: 0.55 },
  { n: 4, y0: 0.13, y1: 0.24, s0: 0.14, s1: 0.22, spd: 0.006, haze: 0.22 },
  { n: 3, y0: 0.3, y1: 0.46, s0: 0.18, s1: 0.28, spd: 0.009, haze: 0.06 },
]

export class Sky {
  readonly root = new THREE.Group()
  private ctx: GameContext
  private mat: THREE.ShaderMaterial
  /** 雲參數 uniform 陣列(建構時配置一次,reset 時就地覆寫) */
  private cloudA: THREE.Vector4[] = []
  private cloudB: THREE.Vector4[] = []

  constructor(ctx: GameContext) {
    this.ctx = ctx

    // ── 太陽局部座標基底(固定光向 → 固定基底)──
    const sunDir = TOON_GLOBALS.uSunDir.value as THREE.Vector3
    const sunRight = new THREE.Vector3().crossVectors(new THREE.Vector3(0, 1, 0), sunDir).normalize()
    const sunUp = new THREE.Vector3().crossVectors(sunDir, sunRight).normalize()

    this.placeClouds()
    const cloudA = this.cloudA
    const cloudB = this.cloudB

    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uZenith: { value: new THREE.Color(PALETTE.skyZenith) },
        uHorizon: { value: new THREE.Color(PALETTE.skyHorizon) },
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uSunCore: { value: new THREE.Color(PALETTE.sunCore) },
        uSunGlow: { value: new THREE.Color(PALETTE.sunGlow) },
        uCloud: { value: new THREE.Color(PALETTE.cloud) },
        uCloudShade: { value: new THREE.Color(PALETTE.cloudShade) },
        uSunDir: TOON_GLOBALS.uSunDir,
        uSunRight: { value: sunRight },
        uSunUp: { value: sunUp },
        uTime: { value: 0 },
        uCloudA: { value: cloudA },
        uCloudB: { value: cloudB },
      },
      vertexShader: SKY_VERT,
      fragmentShader: SKY_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
    })
    const mesh = new THREE.Mesh(new THREE.SphereGeometry(1400, 48, 32), this.mat)
    mesh.frustumCulled = false
    mesh.renderOrder = -100
    this.root.add(mesh)
  }

  /**
   * 用 ctx.rng 佈雲:三層(遠 4 / 中 4 / 高 3),避開太陽方位。
   * 首次呼叫配置 Vector4,之後就地覆寫(uniform 陣列身份不變)。
   * 同種子 → 同天空,因此 reset() 重跑本函式的結果與建構時完全相同;
   * 它存在的另一個目的是讓 rng 資料流位置與全新啟動對齊(見 Game.restart)。
   */
  private placeClouds(): void {
    const ctx = this.ctx
    const sunDir = TOON_GLOBALS.uSunDir.value as THREE.Vector3
    const sunAz = Math.atan2(sunDir.x, sunDir.z)
    let k = 0
    for (const L of CLOUD_LAYERS) {
      for (let i = 0; i < L.n; i++) {
        // 平均分佈方位角 + 抖動;離太陽方位太近就往外推
        let az = ((i + 0.5) / L.n) * Math.PI * 2 + ctx.rng.range(-0.5, 0.5)
        const dSun = ((az - sunAz + Math.PI * 3) % (Math.PI * 2)) - Math.PI
        if (Math.abs(dSun) < 0.42) az += Math.sign(dSun || 1) * (0.42 - Math.abs(dSun) + 0.12)
        const a = new THREE.Vector4(
          az,
          ctx.rng.range(L.y0, L.y1),
          ctx.rng.range(L.s0, L.s1),
          ctx.rng.range(0.5, 0.68) // 縱橫比:扁平的動畫雲
        )
        const b = new THREE.Vector4(
          // 同向飄移(像有一致的風),各雲速度略有差異
          L.spd * ctx.rng.range(0.8, 1.25),
          L.haze,
          ctx.rng.range(0, 100),
          ctx.rng.range(0.13, 0.2) // 陰影帶高度
        )
        if (this.cloudA[k]) {
          this.cloudA[k].copy(a)
          this.cloudB[k].copy(b)
        } else {
          this.cloudA.push(a)
          this.cloudB.push(b)
        }
        k++
      }
    }
  }

  /** 重來一場:雲配置不變,但要重跑抽樣以對齊 rng 資料流 */
  reset(): void {
    this.placeClouds()
  }

  update(_dt: number): void {
    // 雲的飄移一律用決定性模擬時間
    this.mat.uniforms.uTime.value = this.ctx.simTime
  }
}
