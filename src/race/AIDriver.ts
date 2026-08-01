import * as THREE from 'three'
import { coursePointAt, courseTangentAt, gateU, COURSE_LENGTH } from '../core/Course'
import { maxAbsCurvatureAhead } from './CourseAnalysis'
import { GATE_HALF_WIDTH, GATE_PLACEMENTS } from './Gates'
import type { GameContext } from '../core/Context'

/**
 * AI 駕駛:前瞻轉向 + 曲率減速 + 個性化走線 + 犯錯 + 橡皮筋 + 避碰。
 * 只寫入自己那艘船的 throttle / brake / steer / drift,不碰任何物理欄位。
 */

/** 物理端全油門的終端速度(throttle*14 / 阻尼0.35)—— 節流閥前饋用 */
const TERMINAL_SPEED = 40

export interface AIPersonalityDef {
  name: string
  /** 目標速度倍率(激進度) */
  speedMul: number
  /** 過彎側向加速度容忍(m/s²):越高越晚煞、彎中越快 */
  latAccel: number
  /** 煞車前瞻(秒):目標速度掃描距離 = speed*brakeLead + 12 */
  brakeLead: number
  /** 走線游移幅度(公尺) */
  wander: number
  /** 走線游移波長(公尺) */
  wanderLen: number
  /** 每分鐘期望犯錯次數 */
  errorRate: number
  /** 急彎愛用漂移 */
  driftHappy: boolean
  /** 油門抖動幅度(REX 的忽大忽小) */
  throttleJitter: number
  /** 避碰橫向警戒距離(公尺):越小越敢貼身 */
  avoidMargin: number
}

/** 三個 AI 個性(索引 1=KAI、2=MIRA、3=REX) */
export const PERSONALITIES: AIPersonalityDef[] = [
  { name: 'KAI', speedMul: 1.0, latAccel: 8.8, brakeLead: 0.72, wander: 1.6, wanderLen: 130, errorRate: 0.6, driftHappy: true, throttleJitter: 0, avoidMargin: 2.2 },
  { name: 'MIRA', speedMul: 0.965, latAccel: 7.0, brakeLead: 1.55, wander: 0.6, wanderLen: 200, errorRate: 0.12, driftHappy: false, throttleJitter: 0, avoidMargin: 3.4 },
  { name: 'REX', speedMul: 0.975, latAccel: 7.6, brakeLead: 1.0, wander: 4.6, wanderLen: 85, errorRate: 2.4, driftHappy: false, throttleJitter: 0.30, avoidMargin: 3.0 },
]

export type DriveMode = 'locked' | 'race' | 'cruise'

// ── 模組層級暫存 ──
const _target = new THREE.Vector3()
const _tan = new THREE.Vector3()
const _fwd = new THREE.Vector3()

export class AIDriver {
  private ctx: GameContext
  private index: number
  private def: AIPersonalityDef
  private wanderPhase: number

  // 犯錯狀態
  private errorTimer = 0
  private errorOffset = 0
  private errorThrottleMul = 1
  // 橡皮筋平滑值(緩慢逼近,讓玩家察覺不到)
  private rubber = 1

  constructor(ctx: GameContext, index: number, def: AIPersonalityDef) {
    this.ctx = ctx
    this.index = index
    this.def = def
    this.wanderPhase = ctx.rng.range(0, Math.PI * 2)
  }

  /**
   * 每模擬步呼叫。
   * u:本船目前賽道參數;myProgress / playerProgress:連續總進度(圈為單位)
   */
  update(dt: number, mode: DriveMode, u: number, myProgress: number, playerProgress: number): void {
    const b = this.ctx.boats[this.index]
    if (mode === 'locked') {
      // 起跑前:油門鎖 0
      b.throttle = 0
      b.brake = 0
      b.steer = 0
      b.drift = false
      return
    }

    const def = this.def
    const rng = this.ctx.rng
    const arc = u * COURSE_LENGTH

    // ── 犯錯:依 errorRate 觸發 0.6~1.2 秒的走線偏移或油門失誤 ──
    if (mode === 'race') {
      if (this.errorTimer <= 0 && rng.next() < (def.errorRate / 60) * dt) {
        this.errorTimer = rng.range(0.6, 1.2)
        if (rng.next() < 0.55) {
          this.errorOffset = rng.range(4.5, 7.5) * (rng.next() < 0.5 ? -1 : 1)
          this.errorThrottleMul = 1
        } else {
          this.errorOffset = 0
          this.errorThrottleMul = rng.range(0.3, 0.55)
        }
      }
      if (this.errorTimer > 0) this.errorTimer -= dt
    } else {
      this.errorTimer = 0
    }
    const errActive = this.errorTimer > 0 ? Math.min(1, this.errorTimer * 4) : 0 // 收尾漸出
    const errOffset = this.errorOffset * errActive
    const errThrottle = 1 - (1 - this.errorThrottleMul) * errActive

    // ── 橡皮筋:與玩家差距 → 目標速度 ±8% 內微調(緩慢逼近)──
    if (mode === 'race' && this.ctx.race.phase === 'racing') {
      const gapMeters = (playerProgress - myProgress) * COURSE_LENGTH
      const targetRubber = 1 + THREE.MathUtils.clamp(gapMeters / 380, -1, 1) * 0.08
      this.rubber += (targetRubber - this.rubber) * Math.min(1, dt * 0.5)
    }

    // ── 前瞻轉向:瞄準 lookahead 處的賽道點 + 個性化走線偏移 ──
    const lookahead = THREE.MathUtils.clamp(b.speed * 1.2, 15, 40)
    let aimU = u + lookahead / COURSE_LENGTH
    // 走線游移(以弧長為相位,慢速呼吸)
    let lateral = def.wander * Math.sin((arc / def.wanderLen) * Math.PI * 2 + this.wanderPhase) + errOffset

    // 下一門在前瞻範圍內 → 收斂到門中心附近,保證過門
    const gate = GATE_PLACEMENTS[b.nextGate]
    const dGate = ((gateU(b.nextGate) - u + 1) % 1) * COURSE_LENGTH
    if (mode === 'race' && dGate < lookahead + 8) {
      aimU = gateU(b.nextGate)
      lateral = THREE.MathUtils.clamp(lateral, -(GATE_HALF_WIDTH - 4), GATE_HALF_WIDTH - 4) * 0.45
      _target.set(gate.x + gate.lx * lateral, 0, gate.z + gate.lz * lateral)
    } else {
      coursePointAt(aimU, _target)
      courseTangentAt(aimU, _tan)
      _target.x += _tan.z * lateral
      _target.z += -_tan.x * lateral
    }

    // 轉向:目標方位角誤差的比例控制
    _fwd.set(0, 0, 1).applyQuaternion(b.quaternion)
    _fwd.y = 0
    _fwd.normalize()
    let tx = _target.x - b.position.x
    let tz = _target.z - b.position.z
    const tlen = Math.hypot(tx, tz) || 1
    tx /= tlen
    tz /= tlen
    const cross = _fwd.x * tz - _fwd.z * tx
    const dot = _fwd.x * tx + _fwd.z * tz
    let steer = THREE.MathUtils.clamp(Math.atan2(cross, dot) * 1.7, -1, 1)

    // ── 目標速度:基礎 × 個性 × 橡皮筋,再被前方曲率壓低 ──
    let vTarget = TERMINAL_SPEED * def.speedMul * this.rubber
    const scanDist = b.speed * def.brakeLead + 12
    const k = maxAbsCurvatureAhead(u, scanDist)
    if (k > 1e-5) {
      const vCorner = Math.sqrt(def.latAccel / k)
      if (vCorner < vTarget) vTarget = vCorner
    }
    if (mode === 'cruise') vTarget *= 0.45

    // 節流閥:前饋(終端速度比)+ 比例項
    let throttle = THREE.MathUtils.clamp(vTarget / TERMINAL_SPEED + (vTarget - b.speed) * 0.15, 0, 1)
    let brake = b.speed > vTarget + 3.5 ? THREE.MathUtils.clamp((b.speed - vTarget - 3.5) * 0.14, 0, 1) : 0
    throttle *= errThrottle
    // REX:油門忽大忽小
    if (def.throttleJitter > 0) {
      const jit = Math.sin(this.ctx.simTime * 1.9 + this.wanderPhase * 3.1) * 0.5 + Math.sin(this.ctx.simTime * 0.63 + this.wanderPhase) * 0.5
      throttle *= 1 - def.throttleJitter * (0.5 + 0.5 * jit)
    }

    // ── 避碰:前方 12m 錐區內的他船 → 側向閃避 ──
    if (mode === 'race') {
      const leftX = _fwd.z
      const leftZ = -_fwd.x
      for (let j = 0; j < this.ctx.boats.length; j++) {
        if (j === this.index) continue
        const o = this.ctx.boats[j]
        const rx = o.position.x - b.position.x
        const rz = o.position.z - b.position.z
        const ahead = rx * _fwd.x + rz * _fwd.z
        if (ahead <= 0 || ahead > 12) continue
        const lat = rx * leftX + rz * leftZ // 正 = 對方在我左側
        if (Math.abs(lat) > def.avoidMargin) continue
        const strength = (1 - ahead / 12) * (1 - Math.abs(lat) / def.avoidMargin)
        // 對方在左 → 往右閃(steer 正 = 右轉)
        steer += Math.sign(lat || (this.index % 2 === 0 ? 1 : -1)) * strength * 1.1
        // 貼太近時稍收油門(KAI 貼身超車,幾乎不收)
        if (ahead < 6 && Math.abs(lat) < 1.6) throttle *= def.name === 'KAI' ? 0.95 : 0.82
      }
    }

    // ── 漂移:KAI 在急彎且高速時甩尾 ──
    let drift = false
    if (def.driftHappy && mode === 'race') {
      const kNow = maxAbsCurvatureAhead(u, 20)
      drift = kNow > 1 / 42 && b.speed > 17 && Math.abs(steer) > 0.5
    }

    b.throttle = throttle
    b.brake = brake
    b.steer = THREE.MathUtils.clamp(steer, -1, 1)
    b.drift = drift
  }
}
