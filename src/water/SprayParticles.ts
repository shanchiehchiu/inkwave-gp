import * as THREE from 'three'
import { PALETTE } from '../core/Palette'
import { TOON_GLOBALS } from '../rendering/ToonMaterial'
import { sampleOceanHeight } from '../core/WaveConfig'
import type { GameContext } from '../core/Context'

/**
 * 水花粒子 —— InstancedMesh 硬邊白色碎片(1 draw call)。
 *
 * 賽璐璐風格要點:
 *   - 形狀是硬邊菱形(fragment 內 |u|+|v| 剪裁 + foamShade 硬描邊),不是柔霧。
 *   - 尺寸走 3 段離散階梯(像 2~3 幀的手繪動畫),不做連續縮放。
 *   - 運動用「出生狀態 + 解析式軌跡」:pos(τ) = 拋物線 + 水平指數阻尼,
 *     每幀只代入 τ = simTime - birth,決定性且與幀率無關,熱路徑零配置。
 *
 * 觸發:
 *   - 落水('land' 事件,強度 landImpact)→ 環狀爆發
 *   - 漂移(boat.drifting)→ 外側連續噴發
 */

const CAP = 240
const G = 17 // 重力(比真實大,街機式的「脆」)
const DRAG = 1.6 // 水平阻尼係數

// 模組層級暫存(熱路徑零配置)
const _m = new THREE.Matrix4()
const _p = new THREE.Vector3()
const _q = new THREE.Quaternion()
const _qr = new THREE.Quaternion()
const _s = new THREE.Vector3()
const _zAxis = new THREE.Vector3(0, 0, 1)
const _fwd = new THREE.Vector3()
const _side = new THREE.Vector3()
const _zero = new THREE.Matrix4().makeScale(0, 0, 0)

export class SprayParticles {
  readonly mesh: THREE.InstancedMesh
  private ctx: GameContext

  // 粒子欄位(結構化陣列,免物件配置)
  private px = new Float32Array(CAP)
  private py = new Float32Array(CAP)
  private pz = new Float32Array(CAP)
  private vx = new Float32Array(CAP)
  private vy = new Float32Array(CAP)
  private vz = new Float32Array(CAP)
  private birth = new Float32Array(CAP).fill(-1e4)
  private life = new Float32Array(CAP).fill(1)
  private size = new Float32Array(CAP)
  private roll = new Float32Array(CAP)
  private spin = new Float32Array(CAP)
  private cursor = 0

  private driftAccum = new Float64Array(4)
  private lastSim = 0

  /** 重來一場:所有粒子標記為早已死亡(update 會把矩陣歸零),發射器歸零 */
  reset(): void {
    this.birth.fill(-1e4)
    this.driftAccum.fill(0)
    this.cursor = 0
    this.lastSim = this.ctx.simTime // 與建構子一致
  }

  constructor(ctx: GameContext) {
    this.ctx = ctx
    this.lastSim = ctx.simTime

    const geo = new THREE.PlaneGeometry(1, 1)
    const mat = new THREE.ShaderMaterial({
      uniforms: {
        uFoam: { value: new THREE.Color(PALETTE.foam) },
        uFoamShade: { value: new THREE.Color(PALETTE.foamShade) },
        uHazeColor: TOON_GLOBALS.uHazeColor,
        uFogNear: TOON_GLOBALS.uFogNear,
        uFogFar: TOON_GLOBALS.uFogFar,
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vWorldPos;
        void main() {
          vUv = uv;
          #ifdef USE_INSTANCING
            mat4 m = modelMatrix * instanceMatrix;
          #else
            mat4 m = modelMatrix;
          #endif
          vec4 wp = m * vec4(position, 1.0);
          vWorldPos = wp.xyz;
          gl_Position = projectionMatrix * viewMatrix * wp;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uFoam;
        uniform vec3 uFoamShade;
        uniform vec3 uHazeColor;
        uniform float uFogNear;
        uniform float uFogFar;
        varying vec2 vUv;
        varying vec3 vWorldPos;
        void main() {
          // 硬邊菱形剪裁 + 陰影色描邊(賽璐璐碎片,不是煙霧)
          vec2 q = abs(vUv - 0.5);
          float d = q.x + q.y;
          if (d > 0.5) discard;
          vec3 col = mix(uFoam, uFoamShade, step(0.34, d));
          float dist = distance(cameraPosition, vWorldPos);
          col = mix(col, uHazeColor, smoothstep(uFogNear, uFogFar, dist));
          gl_FragColor = vec4(col, 1.0);
        }
      `,
    })

    this.mesh = new THREE.InstancedMesh(geo, mat, CAP)
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage)
    this.mesh.frustumCulled = false
    this.mesh.name = 'spray-particles'
    this.mesh.userData.noOutline = true
    for (let i = 0; i < CAP; i++) this.mesh.setMatrixAt(i, _zero)
  }

  /** 配置一顆粒子(環形覆寫最舊者) */
  private spawn(
    x: number,
    y: number,
    z: number,
    velX: number,
    velY: number,
    velZ: number,
    sz: number,
    lifeSec: number,
    birthTime: number
  ): void {
    const i = this.cursor
    this.cursor = (this.cursor + 1) % CAP
    this.px[i] = x
    this.py[i] = y
    this.pz[i] = z
    this.vx[i] = velX
    this.vy[i] = velY
    this.vz[i] = velZ
    this.size[i] = sz
    this.life[i] = lifeSec
    this.birth[i] = birthTime
    const rng = this.ctx.rng
    this.roll[i] = rng.range(0, Math.PI * 2)
    this.spin[i] = rng.range(-3, 3)
  }

  /** 落水爆發:'land' 事件觸發,強度 0~1 */
  burstLand(boatIndex: number, impact: number): void {
    const boat = this.ctx.boats[boatIndex]
    if (!boat) return
    const rng = this.ctx.rng
    const t = this.ctx.simTime
    const n = Math.min(10 + Math.round(impact * 20), 30)
    const baseY = sampleOceanHeight(boat.position.x, boat.position.z, t) + 0.25
    for (let i = 0; i < n; i++) {
      const a = rng.range(0, Math.PI * 2)
      const ca = Math.cos(a)
      const sa = Math.sin(a)
      const radial = rng.range(2, 4.5) * (0.5 + impact)
      this.spawn(
        boat.position.x + ca * rng.range(0.6, 1.4),
        baseY,
        boat.position.z + sa * rng.range(0.6, 1.4),
        ca * radial + boat.velocity.x * 0.35,
        rng.range(3, 5.5) + impact * 4.5,
        sa * radial + boat.velocity.z * 0.35,
        rng.range(0.22, 0.5) + impact * 0.25,
        rng.range(0.55, 0.95),
        t
      )
    }
  }

  /** 漂移連續噴發(每艘漂移中的船,往彎外側甩) */
  private emitDrift(simDelta: number): void {
    const boats = this.ctx.boats
    const rng = this.ctx.rng
    const t = this.ctx.simTime
    for (let b = 0; b < boats.length && b < 4; b++) {
      const boat = boats[b]
      if (!boat.drifting || boat.airborne || boat.speed < 5) continue
      this.driftAccum[b] += simDelta * 26
      const sgn = boat.steer > 0 ? -1 : 1 // 右轉 → 往左外側甩
      _fwd.set(0, 0, 1).applyQuaternion(boat.quaternion)
      _side.set(1, 0, 0).applyQuaternion(boat.quaternion)
      while (this.driftAccum[b] >= 1) {
        this.driftAccum[b] -= 1
        const backOff = rng.range(0.4, 1.6)
        const x = boat.position.x - _fwd.x * backOff + _side.x * sgn * 0.9
        const z = boat.position.z - _fwd.z * backOff + _side.z * sgn * 0.9
        const lateral = sgn * rng.range(2.6, 4.6) * (0.6 + boat.slipSpeed * 0.08)
        this.spawn(
          x,
          boat.position.y + 0.15,
          z,
          _side.x * lateral + boat.velocity.x * 0.3 + rng.range(-0.6, 0.6),
          rng.range(2.2, 4.2),
          _side.z * lateral + boat.velocity.z * 0.3 + rng.range(-0.6, 0.6),
          rng.range(0.16, 0.34),
          rng.range(0.5, 0.85),
          t
        )
      }
    }
  }

  /** 快進回填:漂移中的船在時間跳躍後補一批「進行中」的水花 */
  backfillDrift(): void {
    const boats = this.ctx.boats
    const rng = this.ctx.rng
    const t = this.ctx.simTime
    for (let b = 0; b < boats.length && b < 4; b++) {
      const boat = boats[b]
      if (!boat.drifting || boat.airborne || boat.speed < 5) continue
      const sgn = boat.steer > 0 ? -1 : 1
      _fwd.set(0, 0, 1).applyQuaternion(boat.quaternion)
      _side.set(1, 0, 0).applyQuaternion(boat.quaternion)
      for (let i = 0; i < 22; i++) {
        const age = rng.range(0.02, 0.8)
        // 出生位置沿速度反推(近似:漂移半徑遠大於 0.8 秒路徑曲率)
        const x = boat.position.x - boat.velocity.x * age - _fwd.x * rng.range(0.4, 1.6) + _side.x * sgn * 0.9
        const z = boat.position.z - boat.velocity.z * age - _fwd.z * rng.range(0.4, 1.6) + _side.z * sgn * 0.9
        const lateral = sgn * rng.range(2.6, 4.6) * (0.6 + boat.slipSpeed * 0.08)
        this.spawn(
          x,
          boat.position.y + 0.15,
          z,
          _side.x * lateral + boat.velocity.x * 0.3,
          rng.range(2.2, 4.2),
          _side.z * lateral + boat.velocity.z * 0.3,
          rng.range(0.16, 0.34),
          rng.range(0.5, 0.85),
          t - age
        )
      }
    }
  }

  update(_dt: number): void {
    const t = this.ctx.simTime
    const simDelta = Math.max(0, Math.min(t - this.lastSim, 0.1))
    this.lastSim = t
    this.emitDrift(simDelta)

    const cam = this.ctx.camera
    for (let i = 0; i < CAP; i++) {
      const tau = t - this.birth[i]
      const lf = this.life[i]
      if (tau < 0 || tau >= lf) {
        this.mesh.setMatrixAt(i, _zero)
        continue
      }
      // 解析式軌跡:水平指數阻尼 + 垂直拋物線
      const damp = (1 - Math.exp(-DRAG * tau)) / DRAG
      const x = this.px[i] + this.vx[i] * damp
      const z = this.pz[i] + this.vz[i] * damp
      const y = this.py[i] + this.vy[i] * tau - 0.5 * G * tau * tau
      if (y < -2) {
        this.mesh.setMatrixAt(i, _zero)
        continue
      }
      // 3 段離散尺寸階梯(2~3 幀式的手繪動畫感)
      const a01 = tau / lf
      const stepMul = a01 < 0.22 ? 0.55 : a01 < 0.7 ? 1.0 : 0.7
      const s = this.size[i] * stepMul
      // 面向相機 + 固定滾轉(緩慢自旋)
      _q.copy(cam.quaternion).multiply(_qr.setFromAxisAngle(_zAxis, this.roll[i] + this.spin[i] * tau))
      _m.compose(_p.set(x, y, z), _q, _s.set(s, s, s))
      this.mesh.setMatrixAt(i, _m)
    }
    this.mesh.instanceMatrix.needsUpdate = true
  }
}
