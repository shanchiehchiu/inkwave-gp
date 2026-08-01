import * as THREE from 'three'
import { oceanGLSL, gerstnerDisplace } from '../core/WaveConfig'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from '../rendering/ToonMaterial'
import { NOISE_GLSL } from './shaderNoise'
import { nearestCourseU, coursePointAt, courseTangentAt, COURSE_LENGTH } from '../core/Course'
import type { GameContext } from '../core/Context'

/**
 * 尾流緞帶 —— 每艘船一條持續尾流,四條合併成一個 BufferGeometry(1 draw call)。
 *
 * 資料模型:
 *   - 每船 POINTS 個取樣點的「移位緩衝」:索引 0 永遠是最新(貼著船尾),
 *     發射新點時整段 copyWithin 後移(in-place,零配置),最舊的自然掉出。
 *   - 每點記錄「靜止參數座標」(Gerstner 未位移的取樣點):頂點著色器
 *     每幀用同源 gerstnerDisplace 重新位移 → 泡沫像真的浮在水面上隨浪起伏,
 *     且與水面網格的波形完全一致(同一份波源)。
 *   - 寬度與消散全在 GPU 由年齡計算:CPU 只在發射時寫入,熱路徑零配置。
 *
 * 視覺:白色泡沫圖樣沿緞帶向後捲動(噪聲域隨時間平移),隨年齡展寬、
 * 邊緣被噪聲啃蝕消散(壽命 5.2 秒);漂移時發射基寬更寬。
 */

const BOATS = 4
const POINTS = 88 // 每船取樣點數
const EMIT_INTERVAL = 0.065 // 秒;POINTS × 間隔 ≈ 5.7s > 壽命
const LIFE = 5.2 // 泡沫壽命(秒)
const STERN_OFFSET = 1.7 // 發射點在船尾後方(公尺)

// 模組層級暫存(熱路徑零配置)
const _fwd = new THREE.Vector3()
const _disp = new THREE.Vector3()
const _cp = new THREE.Vector3()
const _ct = new THREE.Vector3()
const _rest = { x: 0, z: 0 }

/** 反解世界座標 → Gerstner 靜止取樣點(3 次定點迭代) */
function invertToRest(x: number, z: number, t: number): void {
  let px = x
  let pz = z
  for (let i = 0; i < 3; i++) {
    gerstnerDisplace(px, pz, t, _disp)
    px = x - _disp.x
    pz = z - _disp.z
  }
  _rest.x = px
  _rest.z = pz
}

export class WakeRibbons {
  readonly mesh: THREE.Mesh
  private ctx: GameContext
  private posAttr: THREE.BufferAttribute
  private dataAttr: THREE.BufferAttribute
  private dirAttr: THREE.BufferAttribute
  private material: THREE.ShaderMaterial

  private lastEmit = new Float64Array(BOATS)
  private cumDist = new Float64Array(BOATS)
  private lastX = new Float64Array(BOATS)
  private lastZ = new Float64Array(BOATS)

  /** 重來一場:所有尾流點標記為早已死亡,發射器歸零 */
  reset(): void {
    const data = this.dataAttr.array as Float32Array
    for (let i = 0; i < data.length / 4; i++) data[i * 4 + 1] = -1e4
    this.dataAttr.needsUpdate = true
    this.lastEmit.fill(0)
    this.cumDist.fill(0)
    this.lastX.fill(0)
    this.lastZ.fill(0)
  }

  constructor(ctx: GameContext) {
    this.ctx = ctx
    const vertCount = BOATS * POINTS * 2
    const positions = new Float32Array(vertCount * 3)
    const data = new Float32Array(vertCount * 4) // (側 ±1, 出生時間, 基寬, 沿程距離)
    const dirs = new Float32Array(vertCount * 2) // 橫向單位向量
    // 初始全部標記為「早已死亡」
    for (let i = 0; i < vertCount; i++) data[i * 4 + 1] = -1e4

    const geo = new THREE.BufferGeometry()
    this.posAttr = new THREE.BufferAttribute(positions, 3)
    this.dataAttr = new THREE.BufferAttribute(data, 4)
    this.dirAttr = new THREE.BufferAttribute(dirs, 2)
    this.posAttr.setUsage(THREE.DynamicDrawUsage)
    this.dataAttr.setUsage(THREE.DynamicDrawUsage)
    this.dirAttr.setUsage(THREE.DynamicDrawUsage)
    geo.setAttribute('position', this.posAttr)
    geo.setAttribute('aData', this.dataAttr)
    geo.setAttribute('aDir', this.dirAttr)

    // 索引:每船獨立的帶狀網格(相鄰兩點成 1 個四邊形)
    const indices = new Uint32Array(BOATS * (POINTS - 1) * 6)
    let k = 0
    for (let b = 0; b < BOATS; b++) {
      const base = b * POINTS * 2
      for (let j = 0; j < POINTS - 1; j++) {
        const v0 = base + j * 2
        const v1 = v0 + 1
        const v2 = v0 + 2
        const v3 = v0 + 3
        indices[k++] = v0
        indices[k++] = v2
        indices[k++] = v1
        indices[k++] = v1
        indices[k++] = v2
        indices[k++] = v3
      }
    }
    geo.setIndex(new THREE.BufferAttribute(indices, 1))

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uTime: { value: 0 },
        uFoam: { value: new THREE.Color(PALETTE.foam) },
        uFoamShade: { value: new THREE.Color(PALETTE.foamShade) },
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uFogNear: TOON_GLOBALS.uFogNear,
        uFogFar: TOON_GLOBALS.uFogFar,
      },
      vertexShader: /* glsl */ `
        ${oceanGLSL()}
        uniform float uTime;
        attribute vec4 aData;
        attribute vec2 aDir;
        varying float vAcross;
        varying float vAge01;
        varying float vDist;
        varying vec3 vWorldPos;

        void main() {
          float age = uTime - aData.y;
          float age01 = clamp(age / ${LIFE.toFixed(2)}, 0.0, 1.0);
          // 死亡點寬度歸零 → 三角形退化,零像素成本
          float alive = 1.0 - step(0.999, age01);
          float width = aData.z * (0.5 + 1.5 * age01) * alive;
          // 在靜止參數空間內橫向展開,再用同源波形位移 → 緞帶貼著浪面呼吸
          vec2 rest = vec2(position.x, position.z) + aDir * (aData.x * width * 0.5);
          vec3 d = gerstnerDisplace(rest, uTime);
          vec3 wp = vec3(rest.x, 0.0, rest.y) + d;
          wp.y += 0.14;
          vAcross = aData.x;
          vAge01 = age01;
          vDist = aData.w;
          vWorldPos = wp;
          gl_Position = projectionMatrix * viewMatrix * vec4(wp, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        ${NOISE_GLSL}
        uniform float uTime;
        uniform vec3 uFoam;
        uniform vec3 uFoamShade;
        uniform vec3 uHazeColor;
        uniform float uFogNear;
        uniform float uFogFar;
        varying float vAcross;
        varying float vAge01;
        varying float vDist;
        varying vec3 vWorldPos;

        void main() {
          float lat = 1.0 - abs(vAcross);
          // 泡沫圖樣向後捲動(域座標隨時間平移),邊緣被噪聲啃蝕
          float n1 = vnoise(vec2(vDist * 0.5 + uTime * 0.75, vAcross * 1.9));
          float n2 = vnoise(vec2(vDist * 1.45 + uTime * 1.1, vAcross * 3.4 + 4.7));
          float m = lat * 1.65 + n1 * 1.15 - 0.78 - vAge01 * 1.8;
          float w = fwidth(m) * 1.6 + 1e-4;
          float alpha = smoothstep(-w, w, m);
          if (alpha < 0.004) discard;
          // 內斑:泡沫陰影色孔洞,年齡越大孔越多(消散感)
          float hole = smoothstep(-w, w, n2 - 0.52 + vAge01 * 0.4);
          vec3 col = mix(uFoam, uFoamShade, hole * 0.9);
          float dist = distance(cameraPosition, vWorldPos);
          float fogF = smoothstep(uFogNear, uFogFar, dist);
          col = mix(col, uHazeColor, fogF);
          gl_FragColor = vec4(col, alpha * (1.0 - fogF * 0.65));
        }
      `,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    })

    this.mesh = new THREE.Mesh(geo, this.material)
    this.mesh.frustumCulled = false
    this.mesh.renderOrder = 1 // 在不透明水面之後
    this.mesh.name = 'wake-ribbons'
    this.mesh.userData.noOutline = true
  }

  /** 寫入某船第 slot 點(兩個頂點,in-place) */
  private writePoint(
    boat: number,
    slot: number,
    restX: number,
    restZ: number,
    dirX: number,
    dirZ: number,
    birth: number,
    width: number,
    dist: number
  ): void {
    const v = (boat * POINTS + slot) * 2
    const pos = this.posAttr.array as Float32Array
    const dat = this.dataAttr.array as Float32Array
    const dir = this.dirAttr.array as Float32Array
    for (let s = 0; s < 2; s++) {
      const i = v + s
      pos[i * 3] = restX
      pos[i * 3 + 1] = 0
      pos[i * 3 + 2] = restZ
      dat[i * 4] = s === 0 ? -1 : 1
      dat[i * 4 + 1] = birth
      dat[i * 4 + 2] = width
      dat[i * 4 + 3] = dist
      dir[i * 2] = dirX
      dir[i * 2 + 1] = dirZ
    }
  }

  /** 移位緩衝:所有點後移一格(index j → j+1),index 0 空出給新點 */
  private shift(boat: number): void {
    const pos = this.posAttr.array as Float32Array
    const dat = this.dataAttr.array as Float32Array
    const dir = this.dirAttr.array as Float32Array
    const p0 = boat * POINTS * 2
    pos.copyWithin((p0 + 2) * 3, p0 * 3, (p0 + (POINTS - 1) * 2) * 3)
    dat.copyWithin((p0 + 2) * 4, p0 * 4, (p0 + (POINTS - 1) * 2) * 4)
    dir.copyWithin((p0 + 2) * 2, p0 * 2, (p0 + (POINTS - 1) * 2) * 2)
  }

  update(_dt: number): void {
    const t = this.ctx.simTime
    this.material.uniforms.uTime.value = t
    const boats = this.ctx.boats

    for (let b = 0; b < BOATS && b < boats.length; b++) {
      const boat = boats[b]
      // 船尾世界座標(船首朝本地 +Z)
      _fwd.set(0, 0, 1).applyQuaternion(boat.quaternion)
      _fwd.y = 0
      _fwd.normalize()
      const sx = boat.position.x - _fwd.x * STERN_OFFSET
      const sz = boat.position.z - _fwd.z * STERN_OFFSET

      // 沿程距離累計(泡沫圖樣的縱向座標)
      const mx = sx - this.lastX[b]
      const mz = sz - this.lastZ[b]
      this.cumDist[b] += Math.hypot(mx, mz)
      this.lastX[b] = sx
      this.lastZ[b] = sz

      // 橫向方向:速度垂直向(漂移時緞帶沿實際路徑,不沿船首)
      const sp = boat.speed
      let dirX: number
      let dirZ: number
      const vx = boat.velocity.x
      const vz = boat.velocity.z
      const vlen = Math.hypot(vx, vz)
      if (vlen > 2) {
        dirX = -vz / vlen
        dirZ = vx / vlen
      } else {
        dirX = -_fwd.z
        dirZ = _fwd.x
      }

      // 基寬:速度門檻淡入;漂移(側滑)時更寬;空中不留泡沫
      // 門檻要有死區(1.2 m/s):倒數時船身仍被浪推得有零點幾 m/s,
      // 若從 0 線性淡入,緞帶會退化成一條橫貫畫面的一像素白髮絲。
      let width = (1.45 + Math.min(boat.slipSpeed * 0.4, 1.7)) * Math.min(Math.max(sp - 1.2, 0) / 2.4, 1)
      if (boat.airborne) width = 0

      invertToRest(sx, sz, t)

      // 頭點每幀貼著船尾刷新
      this.writePoint(b, 0, _rest.x, _rest.z, dirX, dirZ, t, width, this.cumDist[b])

      // 到時間就發射:頭點凍結成歷史,空出新頭點
      let guard = 0
      while (t - this.lastEmit[b] >= EMIT_INTERVAL && guard < 4) {
        this.shift(b)
        this.writePoint(b, 0, _rest.x, _rest.z, dirX, dirZ, t, width, this.cumDist[b])
        this.lastEmit[b] += EMIT_INTERVAL
        guard++
      }
      if (t - this.lastEmit[b] >= EMIT_INTERVAL) this.lastEmit[b] = t
    }

    this.posAttr.needsUpdate = true
    this.dataAttr.needsUpdate = true
    this.dirAttr.needsUpdate = true
  }

  /**
   * 快進回填:截圖工具用 advanceTo 跳過表演層更新時,依賽道曲線
   * 重建一條合理的歷史軌跡(僅在偵測到模擬時間跳躍時呼叫;
   * 正常遊玩的連續幀不會走到這裡)。
   */
  backfill(): void {
    const t = this.ctx.simTime
    const boats = this.ctx.boats
    for (let b = 0; b < BOATS && b < boats.length; b++) {
      const boat = boats[b]
      const sp = boat.speed
      if (sp < 3) {
        // 靜止:清空緞帶
        const dat = this.dataAttr.array as Float32Array
        const p0 = boat.index * POINTS * 2
        for (let j = 0; j < POINTS * 2; j++) dat[(p0 + j) * 4 + 1] = -1e4
        continue
      }
      const u0 = nearestCourseU(boat.position.x, boat.position.z)
      coursePointAt(u0, _cp)
      const offX = boat.position.x - _cp.x
      const offZ = boat.position.z - _cp.z
      const width = 1.6 + Math.min(boat.slipSpeed * 0.4, 1.8)
      for (let j = 0; j < POINTS; j++) {
        const back = sp * j * EMIT_INTERVAL
        const uj = u0 - back / COURSE_LENGTH
        coursePointAt(uj, _cp)
        courseTangentAt(uj, _ct)
        const px = _cp.x + offX - _ct.x * STERN_OFFSET
        const pz = _cp.z + offZ - _ct.z * STERN_OFFSET
        invertToRest(px, pz, t)
        this.writePoint(b, j, _rest.x, _rest.z, -_ct.z, _ct.x, t - j * EMIT_INTERVAL, width, -back)
      }
      this.cumDist[b] = 0
      this.lastEmit[b] = t
      this.lastX[b] = boat.position.x
      this.lastZ[b] = boat.position.z
    }
    this.posAttr.needsUpdate = true
    this.dataAttr.needsUpdate = true
    this.dirAttr.needsUpdate = true
  }
}
