import * as THREE from 'three'
import { coursePointAt, courseTangentAt, gateU, GATE_COUNT } from '../core/Course'
import { sampleOceanHeight } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { makeToonMaterial, TOON_GLOBALS } from '../rendering/ToonMaterial'
import { computeSmoothedNormals, makeOutlineMaterial, addOutline } from '../rendering/Outline'

/**
 * 檢查門系統:
 *   - 門 1~13:InstancedMesh 條紋浮標柱 ×2 + 頂梁(共 4 個 draw call 含描邊)
 *   - 門 0(起跑/終點):獨立大門,方格旗橫幅(canvas 生成紋理)
 *   - 「下一門」高亮:加法混合的脈動光球 + 門下光條
 * 所有門錨定於水面:每步取樣三點波高 → 升沉 + 橫搖,像真的浮在浪上。
 */

/** 門的半寬(公尺)—— 過門判定與視覺共用 */
export const GATE_HALF_WIDTH = 11

const PILLAR_H = 5.6
/** 柱體吃水深(讓浮標看起來壓在水裡) */
const DRAFT = 1.3
const BEAM_Y = PILLAR_H - DRAFT + 0.35

/** 每座門的靜態放置資訊(中心 xz 與朝向切線) */
export interface GatePlacement {
  x: number
  z: number
  /** 切線(行進方向) */
  tx: number
  tz: number
  /** 左法向 */
  lx: number
  lz: number
  yaw: number
}

export const GATE_PLACEMENTS: GatePlacement[] = []
{
  const p = new THREE.Vector3()
  const t = new THREE.Vector3()
  for (let i = 0; i < GATE_COUNT; i++) {
    coursePointAt(gateU(i), p)
    courseTangentAt(gateU(i), t)
    GATE_PLACEMENTS.push({ x: p.x, z: p.z, tx: t.x, tz: t.z, lx: t.z, lz: -t.x, yaw: Math.atan2(t.x, t.z) })
  }
}

/** 產生紅白條紋浮標柱幾何(頂點色分帶,配 makeToonMaterial 的 vertexColors) */
function makeStripedPillarGeometry(rTop: number, rBottom: number, height: number): THREE.BufferGeometry {
  const geo = new THREE.CylinderGeometry(rTop, rBottom, height, 12, 6)
  const pos = geo.getAttribute('position') as THREE.BufferAttribute
  const colors = new Float32Array(pos.count * 3)
  const cA = new THREE.Color(PALETTE.buoyA)
  const cB = new THREE.Color(PALETTE.buoyB)
  for (let i = 0; i < pos.count; i++) {
    const band = Math.floor(((pos.getY(i) / height + 0.5) * 6 + 0.001))
    const c = band % 2 === 0 ? cA : cB
    colors[i * 3] = c.r
    colors[i * 3 + 1] = c.g
    colors[i * 3 + 2] = c.b
  }
  geo.setAttribute('color', new THREE.BufferAttribute(colors, 3))
  return geo
}

/** canvas 生成方格旗紋理(NearestFilter 保持硬邊) */
function makeCheckerTexture(): THREE.CanvasTexture {
  const cv = document.createElement('canvas')
  cv.width = 64
  cv.height = 16
  const g = cv.getContext('2d')!
  const cell = 8
  for (let y = 0; y < cv.height / cell; y++) {
    for (let x = 0; x < cv.width / cell; x++) {
      g.fillStyle = (x + y) % 2 === 0 ? PALETTE.ink : PALETTE.hudPaper
      g.fillRect(x * cell, y * cell, cell, cell)
    }
  }
  const tex = new THREE.CanvasTexture(cv)
  tex.magFilter = THREE.NearestFilter
  tex.minFilter = THREE.NearestFilter
  tex.wrapS = THREE.RepeatWrapping
  tex.wrapT = THREE.RepeatWrapping
  return tex
}

/** 方格旗橫幅材質:貼圖 + 兩帶階梯打光 + 距離霧(遵守賽璐璐分帶語言) */
function makeCheckerMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    vertexShader: /* glsl */ `
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      void main() {
        vUv = uv;
        vec4 wp = modelMatrix * vec4(position, 1.0);
        vWorldPos = wp.xyz;
        vWorldNormal = normalize(mat3(modelMatrix) * normal);
        gl_Position = projectionMatrix * viewMatrix * wp;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform sampler2D uMap;
      uniform vec3 uSunDir;
      uniform vec3 uHazeColor;
      uniform float uFogNear;
      uniform float uFogFar;
      varying vec2 vUv;
      varying vec3 vWorldPos;
      varying vec3 vWorldNormal;
      void main() {
        vec3 col = texture2D(uMap, vUv * vec2(12.0, 2.0)).rgb;
        vec3 N = normalize(vWorldNormal);
        if (!gl_FrontFacing) N = -N;
        // 兩帶階梯打光,硬邊 + fwidth 抗鋸齒
        float ndl = dot(N, uSunDir) * 0.5 + 0.5;
        float w = fwidth(ndl) * 1.4 + 1e-4;
        float band = smoothstep(0.55 - w, 0.55 + w, ndl);
        col *= mix(0.72, 1.0, band);
        float dist = distance(cameraPosition, vWorldPos);
        col = mix(col, uHazeColor, smoothstep(uFogNear, uFogFar, dist));
        gl_FragColor = vec4(col, 1.0);
      }
    `,
    uniforms: {
      uMap: { value: makeCheckerTexture() },
      uSunDir: TOON_GLOBALS.uSunDir,
      uHazeColor: TOON_GLOBALS.uHazeColor,
      uFogNear: TOON_GLOBALS.uFogNear,
      uFogFar: TOON_GLOBALS.uFogFar,
    },
  })
}

// ── 模組層級暫存(熱路徑零配置)──
const _pos = new THREE.Vector3()
const _quat = new THREE.Quaternion()
const _euler = new THREE.Euler(0, 0, 0, 'YXZ')
const _one = new THREE.Vector3(1, 1, 1)
const _gateM = new THREE.Matrix4()
const _m = new THREE.Matrix4()

export class GateSystem {
  readonly root: THREE.Group

  private pillars: THREE.InstancedMesh
  private beams: THREE.InstancedMesh
  private startGroup: THREE.Group
  private beacon: THREE.Group
  private beaconOrbL: THREE.Mesh
  private beaconOrbR: THREE.Mesh
  private beaconBar: THREE.Mesh
  private beaconMat: THREE.MeshBasicMaterial

  // 柱與梁在門座標系內的靜態偏移矩陣
  private static readonly LOCAL_L = new THREE.Matrix4().makeTranslation(GATE_HALF_WIDTH, PILLAR_H / 2 - DRAFT, 0)
  private static readonly LOCAL_R = new THREE.Matrix4().makeTranslation(-GATE_HALF_WIDTH, PILLAR_H / 2 - DRAFT, 0)
  private static readonly LOCAL_BEAM = new THREE.Matrix4().makeTranslation(0, BEAM_Y, 0)

  constructor() {
    this.root = new THREE.Group()
    this.root.name = 'gates'

    const gateN = GATE_COUNT - 1 // 門 1~13 用 instancing

    // ── 條紋浮標柱(instanced ×26)──
    const pillarGeo = makeStripedPillarGeometry(0.34, 0.52, PILLAR_H)
    const pillarMat = makeToonMaterial({
      color: PALETTE.buoyB,
      vertexColors: true,
      rimStrength: 0.55,
      specStrength: 0.5,
      shininess: 30,
      // 微量自發光:避免背光面在遠處變成濁棕色,賽道元素要隨時可讀
      emissive: PALETTE.buoyB,
      emissiveStrength: 0.14,
    })
    this.pillars = new THREE.InstancedMesh(pillarGeo, pillarMat, gateN * 2)
    this.pillars.frustumCulled = false
    this.pillars.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    // instanced 描邊:共用同一份 instanceMatrix buffer
    computeSmoothedNormals(pillarGeo)
    const pillarOutline = new THREE.InstancedMesh(pillarGeo, makeOutlineMaterial({ thickness: 0.03 }), gateN * 2)
    pillarOutline.frustumCulled = false
    pillarOutline.instanceMatrix = this.pillars.instanceMatrix

    // ── 頂梁(instanced ×13)──
    const beamGeo = new THREE.BoxGeometry(GATE_HALF_WIDTH * 2 + 0.6, 0.62, 0.62)
    const beamMat = makeToonMaterial({
      color: PALETTE.gateGlow,
      rimStrength: 0.3,
      emissive: PALETTE.gateGlow,
      emissiveStrength: 0.5,
    })
    this.beams = new THREE.InstancedMesh(beamGeo, beamMat, gateN)
    this.beams.frustumCulled = false
    this.beams.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    computeSmoothedNormals(beamGeo)
    const beamOutline = new THREE.InstancedMesh(beamGeo, makeOutlineMaterial({ thickness: 0.035 }), gateN)
    beamOutline.frustumCulled = false
    beamOutline.instanceMatrix = this.beams.instanceMatrix

    this.root.add(this.pillars, pillarOutline, this.beams, beamOutline)

    // ── 起跑/終點門(門 0)──
    this.startGroup = new THREE.Group()
    this.startGroup.name = 'startGate'
    const bigPillarGeo = makeStripedPillarGeometry(0.5, 0.72, 8.6)
    const bigPillarMat = makeToonMaterial({
      color: PALETTE.buoyB,
      vertexColors: true,
      rimStrength: 0.55,
      specStrength: 0.5,
      emissive: PALETTE.buoyB,
      emissiveStrength: 0.14,
    })
    for (const side of [1, -1]) {
      const pil = new THREE.Mesh(bigPillarGeo, bigPillarMat)
      pil.position.set(side * (GATE_HALF_WIDTH + 0.6), 8.6 / 2 - DRAFT, 0)
      addOutline(pil, { thickness: 0.04 })
      this.startGroup.add(pil)
    }
    const banner = new THREE.Mesh(new THREE.BoxGeometry(GATE_HALF_WIDTH * 2 + 1.2, 1.9, 0.45), makeCheckerMaterial())
    banner.position.set(0, 8.6 - DRAFT - 0.6, 0)
    addOutline(banner, { thickness: 0.045 })
    this.startGroup.add(banner)
    this.root.add(this.startGroup)

    // ── 下一門高亮:脈動光球 ×2 + 門下光條(加法混合)──
    this.beacon = new THREE.Group()
    this.beacon.name = 'gateBeacon'
    this.beaconMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(PALETTE.gateGlow),
      transparent: true,
      opacity: 0.8,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    })
    const orbGeo = new THREE.SphereGeometry(0.72, 16, 12)
    this.beaconOrbL = new THREE.Mesh(orbGeo, this.beaconMat)
    this.beaconOrbR = new THREE.Mesh(orbGeo, this.beaconMat)
    this.beaconBar = new THREE.Mesh(new THREE.BoxGeometry(GATE_HALF_WIDTH * 2 - 1, 0.3, 0.3), this.beaconMat)
    this.beacon.add(this.beaconOrbL, this.beaconOrbR, this.beaconBar)
    // 光球不需要描邊
    this.beacon.traverse((o) => (o.userData.noOutline = true))
    this.root.add(this.beacon)
  }

  /** 計算門 g 在時間 t 的浮動位姿(升沉 + 橫搖 + 微縱搖),寫入 _pos/_quat */
  private gatePose(g: number, t: number): void {
    const gp = GATE_PLACEMENTS[g]
    const hC = sampleOceanHeight(gp.x, gp.z, t)
    // 兩根柱位置的波高差 → 橫搖
    const hl = sampleOceanHeight(gp.x + gp.lx * GATE_HALF_WIDTH, gp.z + gp.lz * GATE_HALF_WIDTH, t)
    const hr = sampleOceanHeight(gp.x - gp.lx * GATE_HALF_WIDTH, gp.z - gp.lz * GATE_HALF_WIDTH, t)
    // 前後 3m 的波高差 → 縱搖(門面沿切線方向點頭)
    const hf = sampleOceanHeight(gp.x + gp.tx * 3, gp.z + gp.tz * 3, t)
    const hb = sampleOceanHeight(gp.x - gp.tx * 3, gp.z - gp.tz * 3, t)
    _pos.set(gp.x, hC, gp.z)
    _euler.set(Math.atan2(hb - hf, 6), gp.yaw, Math.atan2(hl - hr, GATE_HALF_WIDTH * 2) * 0.8)
    _quat.setFromEuler(_euler)
  }

  /**
   * 每模擬步更新:所有門隨波浮沉;高亮移到玩家下一門並脈動。
   * nextGate: 玩家的下一門索引(0 = 起跑門)
   */
  update(time: number, nextGate: number): void {
    // 門 1~13 instanced 矩陣
    for (let g = 1; g < GATE_COUNT; g++) {
      this.gatePose(g, time)
      _gateM.compose(_pos, _quat, _one)
      const i = (g - 1) * 2
      _m.multiplyMatrices(_gateM, GateSystem.LOCAL_L)
      this.pillars.setMatrixAt(i, _m)
      _m.multiplyMatrices(_gateM, GateSystem.LOCAL_R)
      this.pillars.setMatrixAt(i + 1, _m)
      _m.multiplyMatrices(_gateM, GateSystem.LOCAL_BEAM)
      this.beams.setMatrixAt(g - 1, _m)
    }
    this.pillars.instanceMatrix.needsUpdate = true
    this.beams.instanceMatrix.needsUpdate = true

    // 起跑門浮動
    this.gatePose(0, time)
    this.startGroup.position.copy(_pos)
    this.startGroup.quaternion.copy(_quat)

    // 下一門高亮
    this.gatePose(nextGate, time)
    this.beacon.position.copy(_pos)
    this.beacon.quaternion.copy(_quat)
    const topY = nextGate === 0 ? 8.6 - DRAFT + 0.3 : PILLAR_H - DRAFT + 0.4
    const barY = nextGate === 0 ? 8.6 - DRAFT - 1.9 : BEAM_Y - 0.75
    this.beaconOrbL.position.set(GATE_HALF_WIDTH * (nextGate === 0 ? 1.05 : 1), topY, 0)
    this.beaconOrbR.position.set(-GATE_HALF_WIDTH * (nextGate === 0 ? 1.05 : 1), topY, 0)
    this.beaconBar.position.set(0, barY, 0)
    // gateGlow 脈動
    const pulse = 0.72 + 0.28 * Math.sin(time * 5.2)
    this.beaconMat.opacity = 0.45 + 0.4 * pulse
    const s = 0.9 + 0.35 * pulse
    this.beaconOrbL.scale.setScalar(s)
    this.beaconOrbR.scale.setScalar(s)
    this.beaconBar.scale.set(1, s, s)
  }
}
