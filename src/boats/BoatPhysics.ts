import * as THREE from 'three'
import { GRAVITY, sampleOceanHeight, sampleOceanNormal } from '../core/WaveConfig'
import type { GameContext } from '../core/Context'
import type { BoatState } from '../core/types'

/**
 * 街機快艇物理 —— 一艘船一個實例,於 60Hz 固定步長內決定性完成。
 * 設計哲學:剛體「感」而非剛體模擬。
 *   - 平面運動:速度分解到船首向/側向,側向被「抓地」指數衰減 → 漂移只是把抓地調低
 *   - 垂直運動:五點彈簧-阻尼浮力,合成升力 + 俯仰/翻滾力矩 → 船隨浪打、入槽砸水
 *   - 逆浪衝坡:船首處浪面法線在前進方向的分量直接回饋到加速度(打浪推背感)
 * 所有輸出寫回 BoatState(契約見 core/types.ts)。
 */

// ── 手感調校常數(唯一調整處)────────────────────────────
const THRUST = 15 // 最大推進加速度 m/s²(→ 約 4 秒到極速)
const VMAX = 30 // 常規極速 m/s
const VMAX_BOOST = 38 // 噴射極速 m/s
const BOOST_THRUST_MUL = 1.35 // 噴射推力倍率
const BOOST_MAX_TIME = 1.8 // 滿蓄能可換到的噴射秒數
const DRIFT_CHARGE_TIME = 1.5 // 滿舵持續漂移蓄滿所需秒數
const BRAKE_ACCEL = 22 // 煞車減速度
const REVERSE_MAX = -5 // 倒車速度下限
const COAST_DRAG = 0.3 // 收油門滑行的線性水阻 /s
const OVERSPEED_DRAG = 1.1 // 超過極速後的回拉阻力 /s
const GRIP = 8 // 正常側向抓地(指數衰減率 /s):緊咬,轉向才有「重量」
const GRIP_DRIFT = 2.6 // 漂移時的側向抓地(船尾外甩的來源)
const DRIFT_REDIRECT = 0.75 // 漂移時被抓地吃掉的側滑轉回前進向的比例(保速)
const TURN_LOW = 0.5 // 低速轉向率 rad/s
const TURN_GAIN = 0.95 // 隨速度增益的轉向率 rad/s
const DRIFT_YAW_MUL = 1.25 // 漂移時轉向增益
const STEER_RATE = 9 // 舵輸入平滑速率 /s
const WAVE_PUSH = 12 // 浪面法線 → 縱向加速度的回饋係數
const SPRING = 18 // 每浮力點彈簧強度(m/s² per m 浸深)
const MAX_SUBMERGE = 1.1 // 浸深飽和(避免深埋時彈射)
const VDAMP_DOWN = 6.0 // 下沉方向垂直阻尼(砸水吸收)
const VDAMP_UP = 3.0 // 上浮方向垂直阻尼
const K_PITCH = 5.5 // 俯仰浮力力矩係數
const K_ROLL = 13 // 翻滾浮力力矩係數
const PITCH_DAMP = 4.5
const ROLL_DAMP = 5.5
const LEVEL_PITCH = 1.5 // 回平力矩(輔助穩定)
const LEVEL_ROLL = 2.5
const TRIM_THROTTLE = 0.9 // 油門抬艏力矩
const AIR_NOSE_DROP = 0.5 // 滯空時緩慢低頭 rad/s²
const BANK_STEER = 1.5 // 轉向壓船(視覺 roll)力矩
const LAND_VY_MIN = 2.5 // 低於此下墜速度不算衝擊
const LAND_VY_RANGE = 8 // 衝擊 0→1 對應的下墜速度區間
const LAND_SLOWDOWN = 0.38 // 硬著陸最大水平減速比例
const DRIFT_START_SPEED = 8 // 進入漂移的最低船速
const DRIFT_KEEP_SPEED = 5 // 低於此速度強制結束漂移

/** 五個浮力取樣點(局部座標):船首、中左、中右、艉左、艉右 */
const HULL_POINTS: readonly THREE.Vector3[] = [
  new THREE.Vector3(0, -0.06, 1.55),
  new THREE.Vector3(0.55, -0.12, 0.25),
  new THREE.Vector3(-0.55, -0.12, 0.25),
  new THREE.Vector3(0.5, -0.12, -1.35),
  new THREE.Vector3(-0.5, -0.12, -1.35),
]

// 模組層級暫存(熱路徑零配置)
const _pt = new THREE.Vector3()
const _fwd = new THREE.Vector3()
const _right = new THREE.Vector3()
const _n = new THREE.Vector3()
const _qYaw = new THREE.Quaternion()
const _qPitch = new THREE.Quaternion()
const _qRoll = new THREE.Quaternion()
const _UP = new THREE.Vector3(0, 1, 0)
const _XAXIS = new THREE.Vector3(1, 0, 0)
const _ZAXIS = new THREE.Vector3(0, 0, 1)

function sat(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v
}

export class BoatPhysics {
  /** 航向角(繞 Y;前向 = (sinθ, 0, cosθ)) */
  heading: number
  /** 俯仰(繞局部 X;正 = 船首下沉) */
  pitch = 0
  /** 翻滾(繞局部 Z;正 = 右舷下沉 = 右傾) */
  roll = 0

  private pitchVel = 0
  private rollVel = 0
  private steerSm = 0
  private ctx: GameContext

  constructor(ctx: GameContext, b: BoatState) {
    this.ctx = ctx
    // 由初始四元數還原航向
    _fwd.set(0, 0, 1).applyQuaternion(b.quaternion)
    this.heading = Math.atan2(_fwd.x, _fwd.z)
    // 初始放在水面上,避免第一幀從高處砸落
    b.position.y = sampleOceanHeight(b.position.x, b.position.z, ctx.simTime)
  }

  /** 一個物理步。所有欄位寫回 BoatState。 */
  step(b: BoatState, dt: number): void {
    const t = this.ctx.simTime
    const racing = this.ctx.race.phase === 'racing'

    // justLanded 僅維持一個物理步
    b.justLanded = false

    // ── 舵輸入平滑(手感:舵有「重量」,不是開關)──
    const steerRate = STEER_RATE * dt
    this.steerSm += Math.max(-steerRate, Math.min(steerRate, b.steer - this.steerSm))

    // ── 五點浮力取樣 ──
    let lift = 0
    let pitchAcc = 0
    let rollAcc = 0
    let wetCount = 0
    for (let i = 0; i < HULL_POINTS.length; i++) {
      const lp = HULL_POINTS[i]
      _pt.copy(lp).applyQuaternion(b.quaternion).add(b.position)
      const h = sampleOceanHeight(_pt.x, _pt.z, t)
      const depth = h - _pt.y
      if (depth > 0) {
        wetCount++
        const d = Math.min(depth, MAX_SUBMERGE)
        lift += d * SPRING
        // 船首浸深 → 抬艏(pitch 減);port(+X)浸深 → 抬左舷(roll 增)
        pitchAcc -= lp.z * d * K_PITCH
        rollAcc += lp.x * d * K_ROLL
      }
    }
    const wet = wetCount > 0
    const wetFrac = wetCount / HULL_POINTS.length

    // ── 滯空/落水狀態機 ──
    const wasAirborne = b.airborne
    b.airborne = !wet
    if (b.airborne) {
      b.airTime += dt
    } else if (wasAirborne) {
      // 落水:依垂直速度計算衝擊,硬著陸明顯減速(懲罰換節奏)
      const downSpeed = -b.velocity.y
      const impact = sat((downSpeed - LAND_VY_MIN) / LAND_VY_RANGE)
      b.justLanded = true
      b.landImpact = impact
      if (impact > 0.02) this.ctx.events.emit('land', { boat: b.index, impact })
      b.velocity.x *= 1 - LAND_SLOWDOWN * impact
      b.velocity.z *= 1 - LAND_SLOWDOWN * impact
      b.airTime = 0
    }

    // ── 速度分解到船首向/側向 ──
    _fwd.set(Math.sin(this.heading), 0, Math.cos(this.heading))
    _right.set(-Math.cos(this.heading), 0, Math.sin(this.heading))
    let vF = b.velocity.x * _fwd.x + b.velocity.z * _fwd.z
    let vLat = b.velocity.x * _right.x + b.velocity.z * _right.z

    // ── 漂移狀態機(蓄能 → 噴射)──
    if (!b.drifting) {
      if (b.drift && Math.abs(this.steerSm) > 0.25 && vF > DRIFT_START_SPEED && wet) {
        b.drifting = true
        this.ctx.events.emit('drift-start', { boat: b.index })
      }
    } else {
      b.driftCharge = Math.min(
        1,
        b.driftCharge + (dt * (0.4 + 0.6 * Math.abs(this.steerSm))) / DRIFT_CHARGE_TIME
      )
      if (!b.drift || vF < DRIFT_KEEP_SPEED) {
        const charge = b.driftCharge
        b.drifting = false
        b.driftCharge = 0
        this.ctx.events.emit('drift-end', { boat: b.index, charge })
        if (charge > 0.15) {
          b.boostTimer = charge * BOOST_MAX_TIME
          // 彈弓釋放:殘餘側滑的一半立即轉為前進速度,船「咬回」行進線
          vF += Math.abs(vLat) * 0.5
          vLat *= 0.4
          this.ctx.events.emit('boost-start', { boat: b.index })
        }
      }
    }
    b.boostTimer = Math.max(0, b.boostTimer - dt)
    const boosting = b.boostTimer > 0

    // ── 縱向動力:推進、水阻、浪坡回饋 ──
    const vmax = boosting ? VMAX_BOOST : VMAX
    let aF = 0
    if (wet) {
      const thrust = THRUST * (boosting ? BOOST_THRUST_MUL : 1)
      aF += b.throttle * thrust * Math.max(0, 1 - (Math.max(vF, 0) / vmax) ** 2)
      // 逆浪衝坡:船首浪面法線的前向分量 → 上坡減速、下坡衝浪加速(打浪感)
      _pt.copy(HULL_POINTS[0]).applyQuaternion(b.quaternion).add(b.position)
      sampleOceanNormal(_pt.x, _pt.z, t, _n)
      aF += (_n.x * _fwd.x + _n.z * _fwd.z) * WAVE_PUSH
      // 煞車/倒車
      if (b.brake > 0 && vF > REVERSE_MAX) aF -= b.brake * BRAKE_ACCEL * (vF > 0 ? 1 : 0.35)
      // 滑行水阻(只在收油門時,推力飽和已內含高速阻力)與超速回拉
      aF -= vF * COAST_DRAG * (1 - b.throttle)
      if (vF > vmax) aF -= (vF - vmax) * OVERSPEED_DRAG
    }
    vF += aF * dt
    if (vF < REVERSE_MAX) vF = REVERSE_MAX

    // ── 轉向:隨速度增益,低速遲鈍,漂移更利,滯空減半 ──
    const speedGain = (TURN_LOW + TURN_GAIN * sat(vF / VMAX)) * sat(vF / 10)
    let turnRate = this.steerSm * speedGain * (b.drifting ? DRIFT_YAW_MUL : 1)
    if (b.airborne) turnRate *= 0.5
    this.heading -= turnRate * dt

    // ── 側向抓地:正常緊咬、漂移鬆開(船尾外甩的物理本體)──
    if (wet) {
      const grip = b.drifting ? GRIP_DRIFT : GRIP
      const before = vLat
      vLat *= Math.exp(-grip * wetFrac * dt)
      // 漂移保速:被抓地消耗的側滑,部分「重導向」回前進方向(卡丁車手感核心)
      if (b.drifting) vF += Math.abs(before - vLat) * DRIFT_REDIRECT
    }
    b.slipSpeed = Math.abs(vLat)

    // ── 起跑前的定位阻尼(浪不會把發車格吹散)──
    if (!racing) {
      const hold = Math.exp(-3 * dt)
      vF *= hold
      vLat *= hold
    }

    // ── 垂直:浮力 - 重力 + 阻尼 ──
    b.velocity.y += (lift - GRAVITY) * dt
    if (wet) {
      const vd = b.velocity.y < 0 ? VDAMP_DOWN : VDAMP_UP
      b.velocity.y -= b.velocity.y * vd * wetFrac * dt
    }

    // ── 姿態力矩:浮力 + 回平 + 油門抬艏 + 轉向壓船 ──
    pitchAcc += -this.pitch * LEVEL_PITCH * 4 * wetFrac
    rollAcc += -this.roll * LEVEL_ROLL * 4 * wetFrac
    if (wet) {
      pitchAcc -= b.throttle * TRIM_THROTTLE * sat(vF / 12)
    } else {
      pitchAcc += AIR_NOSE_DROP // 滯空緩慢低頭,落水時船首先觸(帥)
    }
    // 轉向壓船:向右打舵 → 右傾(roll 正),漂移時更誇張
    rollAcc += this.steerSm * BANK_STEER * sat(vF / VMAX) * (b.drifting ? 1.5 : 1) * (wet ? 1 : 0.3)

    this.pitchVel += pitchAcc * dt
    this.rollVel += rollAcc * dt
    const angDamp = 0.25 + 0.75 * wetFrac
    this.pitchVel *= Math.exp(-PITCH_DAMP * angDamp * dt)
    this.rollVel *= Math.exp(-ROLL_DAMP * angDamp * dt)
    this.pitch += this.pitchVel * dt
    this.roll += this.rollVel * dt
    // 安全夾限(不讓船翻覆 —— 街機)
    if (this.pitch > 0.5) (this.pitch = 0.5), (this.pitchVel = Math.min(this.pitchVel, 0))
    if (this.pitch < -0.5) (this.pitch = -0.5), (this.pitchVel = Math.max(this.pitchVel, 0))
    if (this.roll > 0.55) (this.roll = 0.55), (this.rollVel = Math.min(this.rollVel, 0))
    if (this.roll < -0.55) (this.roll = -0.55), (this.rollVel = Math.max(this.rollVel, 0))

    // ── 合成速度與位置積分 ──
    b.velocity.x = _fwd.x * vF + _right.x * vLat
    b.velocity.z = _fwd.z * vF + _right.z * vLat
    b.position.x += b.velocity.x * dt
    b.position.y += b.velocity.y * dt
    b.position.z += b.velocity.z * dt

    // 深埋保險:船心低於水面過多時輕推回(不硬貼,保留砸水感)
    const hC = sampleOceanHeight(b.position.x, b.position.z, t)
    if (b.position.y < hC - 0.9) {
      b.position.y += (hC - 0.9 - b.position.y) * 0.35
      if (b.velocity.y < 0) b.velocity.y *= 0.5
    }

    // ── 姿態合成:yaw ∘ pitch ∘ roll ──
    _qYaw.setFromAxisAngle(_UP, this.heading)
    _qPitch.setFromAxisAngle(_XAXIS, this.pitch)
    _qRoll.setFromAxisAngle(_ZAXIS, this.roll)
    b.quaternion.copy(_qYaw).multiply(_qPitch).multiply(_qRoll)

    // ── 衍生純量 ──
    b.speed = vF
  }
}

/**
 * 船體間碰撞:水平面上的球形近似。
 * 位置分離(不可疊船)+ 沿法線的輕微速度交換(street 碰撞感,不打轉)。
 */
const COLLIDE_RADIUS = 1.3
const RESTITUTION = 0.4

export function resolveBoatCollisions(boats: BoatState[]): void {
  const minDist = COLLIDE_RADIUS * 2
  for (let i = 0; i < boats.length; i++) {
    for (let j = i + 1; j < boats.length; j++) {
      const a = boats[i]
      const c = boats[j]
      // 高度差太大(一船飛越另一船)不碰撞
      if (Math.abs(a.position.y - c.position.y) > 1.6) continue
      let dx = c.position.x - a.position.x
      let dz = c.position.z - a.position.z
      const distSq = dx * dx + dz * dz
      if (distSq >= minDist * minDist) continue
      let dist = Math.sqrt(distSq)
      if (dist < 1e-6) {
        // 完全重合(理論上不會發生):沿索引方向推開
        dx = 1
        dz = 0
        dist = 1
      }
      const nx = dx / dist
      const nz = dz / dist
      // 位置分離:各推一半
      const overlap = minDist - dist
      a.position.x -= nx * overlap * 0.5
      a.position.z -= nz * overlap * 0.5
      c.position.x += nx * overlap * 0.5
      c.position.z += nz * overlap * 0.5
      // 速度交換:沿法線的相對速度若在接近,施加等量反向脈衝
      const rvn = (c.velocity.x - a.velocity.x) * nx + (c.velocity.z - a.velocity.z) * nz
      if (rvn < 0) {
        const p = (-(1 + RESTITUTION) * rvn) / 2
        a.velocity.x -= nx * p
        a.velocity.z -= nz * p
        c.velocity.x += nx * p
        c.velocity.z += nz * p
      }
    }
  }
}
