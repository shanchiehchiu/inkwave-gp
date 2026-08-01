import * as THREE from 'three'
import { coursePointAt, courseTangentAt, COURSE_LENGTH } from '../core/Course'
import { oceanGLSL } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from '../rendering/ToonMaterial'

/**
 * 發光賽道線 —— 沿賽道中心線的帶狀網格。
 * 頂點著色器用與海面「同一組」Gerstner 波位移,保證緞帶貼在浪面上;
 * 片段著色器畫出向前捲動的箭頭虛線 + 柔性光暈,加法混合,遠處隨霧淡出。
 * 幾何一次生成,之後只更新 uTime uniform(熱路徑零配置)。
 */

/** 緞帶總半寬(公尺):核心亮帶約 1.2m 寬,其外是光暈 */
const HALF_WIDTH = 2.0
/** 沿賽道的分段數:每段約 1.2m,足以貼合最短 2.8m 波長 */
const SEGMENTS = 1400
/** 虛線圖樣週期(取 COURSE_LENGTH 的整除值,避免起點接縫) */
const PATTERN_PERIOD_TARGET = 9

const VERT = /* glsl */ `
attribute float aArc;
attribute float aAcross;
uniform float uTime;
varying float vArc;
varying float vAcross;
varying vec3 vWorldPos;

${''}
__OCEAN__

void main() {
  // position 即世界座標(網格置於原點、單位變換)
  vec3 base = position;
  vec3 d = gerstnerDisplace(base.xz, uTime);
  vec3 wp = base + d;
  // 抬離水面避免 z-fighting;隨距離多抬一點,補償遠處海面網格較粗
  float dist = distance(cameraPosition, wp);
  wp.y += 0.14 + dist * 0.004;
  vArc = aArc;
  vAcross = aAcross;
  vWorldPos = wp;
  gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
}
`

const FRAG = /* glsl */ `
uniform vec3 uColor;
uniform vec3 uHot;
uniform float uTime;
uniform float uPeriod;
uniform float uIntensity;
uniform float uFogNear;
uniform float uFogFar;
varying float vArc;
varying float vAcross;
varying vec3 vWorldPos;

void main() {
  float lat = abs(vAcross); // 0(中心)~ 1(緞帶邊緣)
  float aw = fwidth(lat) * 1.5 + 1e-4;
  // 核心亮帶:總寬約 1.2m(lat < 0.3)
  float core = 1.0 - smoothstep(0.30 - aw, 0.30 + aw, lat);

  // 向前捲動的箭頭(chevron)圖樣:中心相位超前 → 尖端朝行進方向
  float p = (vArc - uTime * 7.0) / uPeriod;
  float c = fract(p + lat * 1.1);
  float cw = fwidth(c) * 1.5 + 1e-4;
  float arrow = smoothstep(0.04 - cw, 0.04 + cw, c) * (1.0 - smoothstep(0.46 - cw, 0.46 + cw, c));

  // 柔性光暈(加法混合下自然發光)
  float glow = pow(max(1.0 - lat, 0.0), 2.4) * 0.34;

  // 加法混合疊在藍色海面上時,若三個色頻都疊到頂會洗成青白色而不是綠色,
  // 壓低藍頻貢獻(海水背景本身藍頻已經很高),讓疊加後仍讀成飽和綠
  vec3 addTint = uColor * vec3(0.92, 1.05, 0.42);

  // 常亮底 + 高對比捲動箭頭,讓「方向感」一眼可讀
  vec3 col = addTint * core * (0.38 + 1.15 * arrow) + addTint * glow + uHot * (core * arrow * 0.12);

  // 距離霧:加法混合 → 淡出至 0 即融入背景
  float dist = distance(cameraPosition, vWorldPos);
  col *= (1.0 - smoothstep(uFogNear, uFogFar, dist)) * uIntensity;
  gl_FragColor = vec4(col, 1.0);
}
`

export class RaceLine {
  readonly mesh: THREE.Mesh
  private readonly uTime: THREE.IUniform

  constructor() {
    const vertCount = (SEGMENTS + 1) * 2
    const positions = new Float32Array(vertCount * 3)
    const arcs = new Float32Array(vertCount)
    const across = new Float32Array(vertCount)
    const indices = new Uint32Array(SEGMENTS * 6)

    const p = new THREE.Vector3()
    const t = new THREE.Vector3()
    for (let i = 0; i <= SEGMENTS; i++) {
      const u = i / SEGMENTS
      coursePointAt(u, p)
      courseTangentAt(u, t)
      // 左法向 =(t.z, 0, -t.x)
      const lx = t.z
      const lz = -t.x
      const a = i * 2
      positions[a * 3] = p.x + lx * HALF_WIDTH
      positions[a * 3 + 1] = 0
      positions[a * 3 + 2] = p.z + lz * HALF_WIDTH
      positions[(a + 1) * 3] = p.x - lx * HALF_WIDTH
      positions[(a + 1) * 3 + 1] = 0
      positions[(a + 1) * 3 + 2] = p.z - lz * HALF_WIDTH
      arcs[a] = u * COURSE_LENGTH
      arcs[a + 1] = u * COURSE_LENGTH
      across[a] = -1
      across[a + 1] = 1
    }
    for (let i = 0; i < SEGMENTS; i++) {
      const a = i * 2
      const o = i * 6
      indices[o] = a
      indices[o + 1] = a + 1
      indices[o + 2] = a + 2
      indices[o + 3] = a + 1
      indices[o + 4] = a + 3
      indices[o + 5] = a + 2
    }

    const geo = new THREE.BufferGeometry()
    geo.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    geo.setAttribute('aArc', new THREE.BufferAttribute(arcs, 1))
    geo.setAttribute('aAcross', new THREE.BufferAttribute(across, 1))
    geo.setIndex(new THREE.BufferAttribute(indices, 1))

    // 圖樣週期取整除值,起點無接縫
    const period = COURSE_LENGTH / Math.round(COURSE_LENGTH / PATTERN_PERIOD_TARGET)

    this.uTime = { value: 0 }
    const makeMat = (intensity: number, depthTest: boolean) =>
      new THREE.ShaderMaterial({
        vertexShader: VERT.replace('__OCEAN__', oceanGLSL()),
        fragmentShader: FRAG,
        uniforms: {
          uTime: this.uTime, // 兩層共享同一個時間 uniform
          uColor: { value: new THREE.Color(PALETTE.raceLine) },
          uHot: { value: new THREE.Color(PALETTE.waterSparkle) },
          uPeriod: { value: period },
          uIntensity: { value: intensity },
          uFogNear: TOON_GLOBALS.uFogNear,
          uFogFar: TOON_GLOBALS.uFogFar,
        },
        transparent: true,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest,
        side: THREE.DoubleSide,
      })

    this.mesh = new THREE.Mesh(geo, makeMat(1, true))
    this.mesh.name = 'raceLine'
    this.mesh.frustumCulled = false // 緞帶環繞全賽道,不做視錐剔除
    this.mesh.renderOrder = 4 // 在不透明水面之後繪製
    this.mesh.matrixAutoUpdate = false

    // 幽靈疊層:不做深度測試的微亮版本 —— 賽道線被浪峰遮住時仍隱約可讀
    const ghost = new THREE.Mesh(geo, makeMat(0.16, false))
    ghost.name = 'raceLineGhost'
    ghost.frustumCulled = false
    ghost.renderOrder = 5
    ghost.matrixAutoUpdate = false
    this.mesh.add(ghost)
  }

  /** 每模擬步:推進捲動圖樣與波面位移時間 */
  update(time: number): void {
    this.uTime.value = time
  }
}
