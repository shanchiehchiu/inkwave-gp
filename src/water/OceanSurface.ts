import * as THREE from 'three'
import { oceanGLSL } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from '../rendering/ToonMaterial'
import { NOISE_GLSL } from './shaderNoise'

/**
 * 無限海面 —— 單一放射狀網格(蛛網盤),1 個 draw call。
 *
 * 網格策略:
 *   - 以相機為圓心的同心圓盤:內圈 1.2m 均勻間距(半徑 48m 內),
 *     其外半徑幾何遞增(徑向間距 ≈ 切向間距,格子近似正方),
 *     一路蓋到 2400m(霧距 950m 之外),外緣完全融入 haze,地平線乾淨。
 *   - 單一連續拓撲 → 天生零接縫、零 LOD 邊界,不會有 popping。
 *   - 跟隨相機:以 1.2m 格距對齊平移(不旋轉),兩次對齊間頂點在世界空間
 *     完全靜止,消除「水面跟著相機游移」的假象。
 *   - 遠處位移淡出(340→880m):一來消除遠處欠取樣的鋸齒閃爍,
 *     二來讓地平線收成一條乾淨的直線(遠海本來就該平)。
 *
 * 著色策略(賽璐璐):
 *   - 逐像素重建波高與解析法線(與頂點同一份 oceanGLSL 波源),
 *     所以分帶邊界即使在遠處頂點稀疏區也依然銳利。
 *   - 三帶硬過渡(waterDeep/Mid/Crest)以「高度 + 坡度」的能量值分帶,
 *     並加低頻噪聲擾動邊界,像手繪水彩的帶緣。
 *   - 波峰泡沫:高度+坡度雙閾值驅動,兩層演化噪聲做硬邊碎形圖樣。
 *   - 船體泡沫環:至多 4 艘船 (x, z, 強度, 半徑) uniform,硬邊環+噪聲擾動。
 *   - 量化 sparkle:世界空間格胞內的硬邊菱形光斑,以 1/6 秒步進出現/消失。
 */

const ANGULAR = 256 // 角向段數
const INNER_STEP = 1.2 // 內圈徑向間距(公尺)= 相機對齊格距
const INNER_RADIUS = 48 // 均勻內圈的範圍
const OUTER_RADIUS = 2400 // 總半徑(霧距之外)
const MAX_STEP = 34 // 最外圈的徑向間距上限

function buildDiscGeometry(): THREE.BufferGeometry {
  // 徑向刻度:內圈均勻,外圈幾何遞增(徑向 ≈ 切向間距)
  const radii: number[] = []
  let r = INNER_STEP
  while (r < INNER_RADIUS) {
    radii.push(r)
    r += INNER_STEP
  }
  const growth = (2 * Math.PI) / ANGULAR
  while (r < OUTER_RADIUS) {
    radii.push(r)
    r += Math.min(Math.max(r * growth, INNER_STEP), MAX_STEP)
  }
  radii.push(r)

  const rings = radii.length
  const vertCount = 1 + rings * ANGULAR
  const positions = new Float32Array(vertCount * 3)
  // 中心點(索引 0)
  positions[0] = 0
  positions[1] = 0
  positions[2] = 0
  for (let i = 0; i < rings; i++) {
    const rad = radii[i]
    for (let j = 0; j < ANGULAR; j++) {
      const a = (j / ANGULAR) * Math.PI * 2
      const idx = (1 + i * ANGULAR + j) * 3
      positions[idx] = Math.cos(a) * rad
      positions[idx + 1] = 0
      positions[idx + 2] = Math.sin(a) * rad
    }
  }

  const triCount = ANGULAR + (rings - 1) * ANGULAR * 2
  const indices = new Uint32Array(triCount * 3)
  let k = 0
  // 中心扇形
  for (let j = 0; j < ANGULAR; j++) {
    const j1 = (j + 1) % ANGULAR
    indices[k++] = 0
    indices[k++] = 1 + j
    indices[k++] = 1 + j1
  }
  // 環與環之間的四邊形
  for (let i = 1; i < rings; i++) {
    const inner = 1 + (i - 1) * ANGULAR
    const outer = 1 + i * ANGULAR
    for (let j = 0; j < ANGULAR; j++) {
      const j1 = (j + 1) % ANGULAR
      const a = inner + j
      const b = inner + j1
      const c = outer + j
      const d = outer + j1
      indices[k++] = a
      indices[k++] = c
      indices[k++] = b
      indices[k++] = b
      indices[k++] = c
      indices[k++] = d
    }
  }

  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
  geo.setIndex(new THREE.BufferAttribute(indices, 1))
  return geo
}

export class OceanSurface {
  readonly mesh: THREE.Mesh
  readonly material: THREE.ShaderMaterial
  /** 至多 4 艘船的泡沫環資料:(x, z, 強度, 半徑) */
  readonly boatUniform: THREE.Vector4[] = [
    new THREE.Vector4(0, 0, 0, 3),
    new THREE.Vector4(0, 0, 0, 3),
    new THREE.Vector4(0, 0, 0, 3),
    new THREE.Vector4(0, 0, 0, 3),
  ]

  constructor() {
    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uDeep: { value: new THREE.Color(PALETTE.waterDeep) },
        uMid: { value: new THREE.Color(PALETTE.waterMid) },
        uCrest: { value: new THREE.Color(PALETTE.waterCrest) },
        uFoam: { value: new THREE.Color(PALETTE.foam) },
        uFoamShade: { value: new THREE.Color(PALETTE.foamShade) },
        uSparkle: { value: new THREE.Color(PALETTE.waterSparkle) },
        uBoats: { value: this.boatUniform },
        // 共享全域(同物件參照,全場景同步)
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uFogNear: TOON_GLOBALS.uFogNear,
        uFogFar: TOON_GLOBALS.uFogFar,
        uSunDir: TOON_GLOBALS.uSunDir,
      },
      vertexShader: /* glsl */ `
        ${oceanGLSL()}
        uniform float uTime;
        varying vec2 vRest;
        varying vec3 vWorldPos;
        varying float vFade;

        void main() {
          vec3 wp = (modelMatrix * vec4(position, 1.0)).xyz;
          vRest = wp.xz;
          // 遠處位移淡出:網格以相機為圓心,直接用頂點半徑
          float rad = length(position.xz);
          vFade = 1.0 - smoothstep(340.0, 880.0, rad);
          vec3 d = gerstnerDisplace(wp.xz, uTime) * vFade;
          wp += d;
          vWorldPos = wp;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        ${oceanGLSL()}
        ${NOISE_GLSL}
        uniform float uTime;
        uniform vec3 uDeep;
        uniform vec3 uMid;
        uniform vec3 uCrest;
        uniform vec3 uFoam;
        uniform vec3 uFoamShade;
        uniform vec3 uSparkle;
        uniform vec3 uHazeColor;
        uniform vec3 uSunDir;
        uniform float uFogNear;
        uniform float uFogFar;
        uniform vec4 uBoats[4];
        varying vec2 vRest;
        varying vec3 vWorldPos;
        varying float vFade;

        void main() {
          // ── 逐像素重建波場(與頂點同源):遠處頂點稀疏也不會糊 ──
          vec3 d = gerstnerDisplace(vRest, uTime);
          float h = d.y * vFade;
          vec3 N = gerstnerNormal(vRest, uTime);
          N = normalize(mix(vec3(0.0, 1.0, 0.0), N, vFade));
          float slope = 1.0 - N.y;
          float dist = distance(cameraPosition, vWorldPos);

          // ── 三帶硬過渡:高度+坡度的「能量值」+ 兩層手繪感邊界擾動 ──
          // 低頻擾動讓帶的大形不規則,高頻擾動讓帶緣有筆觸的細碎感
          float wob = (vnoise(vRest * 0.34 + vec2(uTime * 0.13, -uTime * 0.09)) - 0.5) * 0.34
                    + (vnoise(vRest * 0.95 + vec2(-uTime * 0.2, uTime * 0.16)) - 0.5) * 0.16;
          // 主湧浪相位:給色帶方向感。六道波的坡度是各向同性干涉場,
          // 權重一高、俯瞰時整片水就變成迷彩斑塊;因此以「高度 + 主湧浪」為主、坡度只當點綴。
          float swell = swellSin(vRest, uTime);
          float e = h * 1.45 + swell * 0.42 + slope * 0.75 + wob;
          float w = fwidth(e) * 1.7 + 1e-4;
          // 深水帶門檻壓低:深色該是「浪谷的陰影」,佔畫面少數。
          // 門檻太高時深色會跟中間帶各佔一半,兩塊高對比色互咬 → 讀起來像迷彩,不像水。
          float bMid = smoothstep(-1.02 - w, -1.02 + w, e);
          float bCrest = smoothstep(0.86 - w, 0.86 + w, e);
          vec3 col = mix(uDeep, mix(uMid, uCrest, bCrest), bMid);

          // ── 湧浪脊線:沿主湧浪波峰的細亮筆觸 ──
          // 俯瞰時最能把「這是水」讀出來的一筆:成群平行的長線,而不是散落的斑塊。
          float ridge = smoothstep(0.9, 0.99, swell + wob * 0.5);
          col = mix(col, uCrest, ridge * bMid * (1.0 - bCrest) * 0.75);
          // 深水帶也補一筆更淡的脊線:掠角視角下近景常常整片落在深水帶,
          // 若脊線只長在中間帶,畫面下半就會是一塊沒有任何筆觸的死色。
          col = mix(col, uMid, ridge * (1.0 - bMid) * 0.5);

          // ── 波峰泡沫:必須「同時」在浪脊上且夠高夠陡,才會翻白 ──
          // 只用「高度 OR 坡度」的話,六波干涉場裡有大片連通的高值區,
          // 泡沫會長成一坨坨的浮冰;乘上主湧浪相位後才會收成沿浪脊的碎白頭。
          float foamDrive = (smoothstep(0.74, 1.22, h) * 0.66 + smoothstep(0.26, 0.46, slope) * 0.5)
                          * smoothstep(0.1, 0.72, swell + wob);
          float fn1 = vnoise(vRest * 0.85 + vec2(uTime * 0.34, -uTime * 0.22));
          float fn2 = vnoise(vRest * 2.6 + vec2(-uTime * 0.51, uTime * 0.4));
          float fm = foamDrive + (fn1 * 0.62 + fn2 * 0.38) * 0.72 - 0.82;
          float fw2 = fwidth(fm) * 1.6 + 1e-4;
          float foamMask = smoothstep(-fw2, fw2, fm);
          // 泡沫內斑:泡沫陰影色的孔洞,像手繪網點
          float hole = smoothstep(-fw2, fw2, fn2 - 0.62);
          vec3 foamCol = mix(uFoam, uFoamShade, hole * 0.8);

          // ── 船體泡沫環:貼船實心 + 外圈噪聲擾動硬邊環 ──
          // 注意:此分支內不可用 fwidth(非均勻控制流的導數未定義,會產生灰洗與邊界圈),
          // 改用固定世界空間 AA 寬度(環只出現在船邊近處,足夠銳利)。
          float ring = 0.0;
          for (int i = 0; i < 4; i++) {
            vec4 b = uBoats[i];
            vec2 rel = vWorldPos.xz - b.xy;
            float dq = dot(rel, rel);
            float R = b.w;
            if (b.z > 0.12 && dq < (R + 1.5) * (R + 1.5)) {
              // 擾動量隨半徑縮放:固定值在小環上會把環整個啃掉
              float rr = sqrt(dq) + (vnoise(rel * 2.3 + vec2(uTime * 0.9, -uTime * 0.6)) - 0.5) * R * 0.34;
              float rw = 0.09;
              float band = smoothstep(R * 0.62 - rw, R * 0.62 + rw, rr) * (1.0 - smoothstep(R - rw, R + rw, rr));
              float core = 1.0 - smoothstep(R * 0.48 - rw, R * 0.48 + rw, rr);
              // 強度不做半透明,而是「啃蝕」:速度低時環被噪聲吃出缺口,依然硬邊
              float erode = (1.0 - min(b.z, 1.0)) * (0.35 + 0.5 * vnoise(rel * 2.2 + vec2(uTime * 0.4, -uTime * 0.5)));
              float mask = max(band, core) - erode;
              ring = max(ring, smoothstep(0.27, 0.43, mask));
            }
          }
          foamMask = max(foamMask, ring);
          col = mix(col, foamCol, foamMask);

          // ── 量化 sparkle:格胞硬邊菱形光斑,1/6 秒步進出現/消失 ──
          vec3 V = normalize(cameraPosition - vWorldPos);
          vec3 Hh = normalize(uSunDir + V);
          float glint = max(dot(N, Hh), 0.0);
          float sFade = 1.0 - smoothstep(150.0, 340.0, dist);
          if (sFade > 0.01) {
            vec2 sc = vRest * 0.9;
            vec2 cellId = floor(sc);
            vec2 fp = fract(sc) - 0.5;
            float tq = floor(uTime * 6.0);
            float rnd = hash21(cellId + vec2(tq * 0.613, tq * 0.271));
            // 只長在最亮的浪脊帶上:鋪滿整片會變成撒紙屑,而不是水面反光
            float density = smoothstep(0.42, 0.85, glint) * sFade * bCrest;
            float on = step(1.0 - density * 0.42, rnd);
            vec2 jit = vec2(hash21(cellId + 3.7), hash21(cellId + 8.1)) - 0.5;
            vec2 q = fp - jit * 0.7;
            // 沿主湧浪方向拉長成短筆觸(菱形點會像紙屑,短劃線才像手繪的反光)
            vec2 qs = vec2(dot(q, SWELL_DIR), q.x * -SWELL_DIR.y + q.y * SWELL_DIR.x);
            float dia = abs(qs.x) * 0.5 + abs(qs.y) * 1.7;
            float sz = 0.065 + 0.055 * hash21(cellId + 5.3) + 0.05 * step(0.99, rnd);
            float star = 1.0 - smoothstep(sz - fwidth(dia), sz + fwidth(dia), dia);
            col = mix(col, uSparkle, star * on);
          }

          // ── 距離霧:遠海融入 haze,與天際線無縫相接 ──
          col = mix(col, uHazeColor, smoothstep(uFogNear, uFogFar, dist));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
      side: THREE.DoubleSide,
    })

    this.mesh = new THREE.Mesh(buildDiscGeometry(), this.material)
    this.mesh.frustumCulled = false
    this.mesh.name = 'ocean-surface'
    // 水面不需要 Sobel 內線,也不需要反轉外殼
    this.mesh.userData.noOutline = true
  }

  /** 每幀:更新時間並以格距對齊跟隨相機(不旋轉 → 頂點在世界空間靜止) */
  update(time: number, camX: number, camZ: number): void {
    this.material.uniforms.uTime.value = time
    this.mesh.position.x = Math.round(camX / INNER_STEP) * INNER_STEP
    this.mesh.position.z = Math.round(camZ / INNER_STEP) * INNER_STEP
  }
}
