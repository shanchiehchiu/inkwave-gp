import * as THREE from 'three'
import { nearestCourseU, courseTangentAt, GATE_COUNT } from '../core/Course'
import { TOTAL_LAPS } from '../core/Context'
import type { GameContext } from '../core/Context'
import { RaceLine } from './RaceLine'
import { GateSystem, GATE_PLACEMENTS, GATE_HALF_WIDTH } from './Gates'
import { CornerSigns } from './CornerSigns'
import { AIDriver, PERSONALITIES, type DriveMode } from './AIDriver'

/**
 * 賽事管理 —— 賽道視覺(發光賽道線、浮動檢查門、彎道預告、起終點門)、
 * 賽事邏輯(倒數、過門、圈數、名次、逆向、完賽結算)與三個個性 AI。
 * API 契約:constructor(ctx) / update(dt)(於物理步前呼叫,寫入 AI 船輸入)。
 */
export class RaceManager {
  private ctx: GameContext

  // ── 視覺 ──
  private root = new THREE.Group()
  private raceLine = new RaceLine()
  private gates = new GateSystem()
  private signs = new CornerSigns()

  // ── AI ──
  private drivers: AIDriver[] = []

  // ── 進度追蹤(索引 = 船號)──
  /** 上一步的賽道參數 u(nearestCourseU 的 hint) */
  private us: number[] = []
  /** 連續總進度(圈為單位;起跑線前為負) */
  private progress: number[] = []
  /** 累積過門數(依序;跳門不計) */
  private gateSeq: number[] = []
  /** 本圈起始時刻 */
  private lapStart: number[] = []
  /** 逆向持續計時 */
  private wrongTimer: number[] = []

  private lastTick = 4
  private raceOver = false
  /** 名次排序用(重複使用,零配置) */
  private order: number[] = []

  constructor(ctx: GameContext) {
    this.ctx = ctx
    ctx.race.phase = 'countdown'
    ctx.race.countdown = 3
    ctx.race.raceTime = 0
    ctx.race.totalLaps = TOTAL_LAPS

    // 視覺掛上場景
    this.root.name = 'race'
    this.root.add(this.raceLine.mesh, this.gates.root, this.signs.root)
    ctx.scene.add(this.root)

    this.initBoats()
  }

  /**
   * 逐船初始化進度追蹤與 AI(建構與 reset 共用同一條路徑)。
   * AIDriver 建構會消耗 ctx.rng,因此本函式的抽樣順序必須維持不變。
   */
  private initBoats(): void {
    const ctx = this.ctx
    this.us.length = 0
    this.progress.length = 0
    this.gateSeq.length = 0
    this.lapStart.length = 0
    this.wrongTimer.length = 0
    this.order.length = 0
    this.drivers.length = 0
    for (const b of ctx.boats) {
      const u = nearestCourseU(b.position.x, b.position.z)
      this.us.push(u)
      // 起跑格在起跑線後方 → u 接近 1,連續進度從小負值起算
      this.progress.push(u > 0.5 ? u - 1 : u)
      this.gateSeq.push(0)
      this.lapStart.push(0)
      this.wrongTimer.push(0)
      this.order.push(b.index)
      b.nextGate = 0
      if (!b.isPlayer) this.drivers.push(new AIDriver(ctx, b.index, PERSONALITIES[b.index - 1]))
    }
  }

  /** 重來一場:賽事狀態回到倒數,進度追蹤與 AI 全部重建 */
  reset(): void {
    const race = this.ctx.race
    race.phase = 'countdown'
    race.countdown = 3
    race.raceTime = 0
    race.totalLaps = TOTAL_LAPS
    this.lastTick = 4
    this.raceOver = false
    this.initBoats()
  }

  update(dt: number): void {
    const race = this.ctx.race
    const t = this.ctx.simTime

    // ── 視覺永遠先更新(倒數與結算階段門也要浮沉)──
    this.raceLine.update(t)
    this.gates.update(t, this.ctx.boats[0].nextGate)
    this.signs.update(t)

    if (race.phase === 'countdown') {
      race.countdown -= dt
      const c = Math.max(0, Math.ceil(race.countdown - 1e-6))
      if (c < this.lastTick) {
        this.lastTick = c
        this.ctx.events.emit('countdown-tick', c)
        if (c === 0) {
          race.phase = 'racing'
          race.raceTime = 0
          this.ctx.events.emit('race-start')
        }
      }
      // 起跑前所有 AI 油門鎖 0(玩家由 Game.ts 鎖)
      for (const d of this.drivers) d.update(dt, 'locked', 0, 0, 0)
      return
    }

    if (race.phase === 'intro') {
      for (const d of this.drivers) d.update(dt, 'locked', 0, 0, 0)
      return
    }

    if (race.phase === 'racing') {
      race.raceTime += dt
      this.trackProgress(dt)
      this.updatePositions()
    } else {
      // finished:僅維持追蹤讓 AI 沿賽道巡航(結算運鏡好看)
      this.trackProgressLight()
    }

    // ── AI 駕駛 ──
    const playerProg = this.progress[0]
    for (let k = 0; k < this.drivers.length; k++) {
      const idx = k + 1 // AI 船號 1..3
      const b = this.ctx.boats[idx]
      const mode: DriveMode = race.phase === 'racing' && !b.finished ? 'race' : 'cruise'
      this.drivers[k].update(dt, mode, this.us[idx], this.progress[idx], playerProg)
    }
  }

  // ── 進度 / 過門 / 圈數 / 逆向 ──

  private trackProgress(dt: number): void {
    const race = this.ctx.race
    for (const b of this.ctx.boats) {
      const i = b.index
      const u = nearestCourseU(b.position.x, b.position.z, this.us[i])
      let d = u - this.us[i]
      if (d > 0.5) d -= 1
      else if (d < -0.5) d += 1
      this.us[i] = u
      this.progress[i] += d
      if (!b.finished) b.totalProgress = this.progress[i]

      if (b.finished) continue

      // 過門判定:距下一門中心 < 門半寬(依序;跳門不計)
      const g = this.gateSeq[i] % GATE_COUNT
      const gp = GATE_PLACEMENTS[g]
      const dx = b.position.x - gp.x
      const dz = b.position.z - gp.z
      if (dx * dx + dz * dz < GATE_HALF_WIDTH * GATE_HALF_WIDTH) {
        const prevSeq = this.gateSeq[i]
        this.gateSeq[i]++
        b.nextGate = this.gateSeq[i] % GATE_COUNT
        this.ctx.events.emit('gate-pass', { boat: i, gate: g })
        if (g === 0) {
          if (prevSeq === 0) {
            // 第一次跨越起跑線:開始計第 1 圈
            this.lapStart[i] = race.raceTime
          } else {
            // 過完全部門再回到起點門 → 完成一圈
            const lapTime = race.raceTime - this.lapStart[i]
            this.lapStart[i] = race.raceTime
            b.lapTimes.push(lapTime)
            this.ctx.events.emit('lap-complete', { boat: i, lap: b.lap, time: lapTime })
            if (b.lap >= TOTAL_LAPS) {
              this.finishBoat(b.index, race.raceTime)
            } else {
              b.lap++
            }
          }
        }
      }

      // 逆向偵測:速度與賽道切線點積 < 0 持續 1.5 秒
      courseTangentAt(u, _tan)
      const along = b.velocity.x * _tan.x + b.velocity.z * _tan.z
      if (along < -0.5 && b.speed > 3) {
        this.wrongTimer[i] += dt
        if (this.wrongTimer[i] >= 1.5 && !b.wrongWay) {
          b.wrongWay = true
          this.ctx.events.emit('wrong-way', { boat: i, wrong: true })
        }
      } else if (along > 0.5) {
        this.wrongTimer[i] = 0
        if (b.wrongWay) {
          b.wrongWay = false
          this.ctx.events.emit('wrong-way', { boat: i, wrong: false })
        }
      }
    }
  }

  /** finished 階段:只維持 u/progress 追蹤(供 AI 巡航走線) */
  private trackProgressLight(): void {
    for (const b of this.ctx.boats) {
      const i = b.index
      const u = nearestCourseU(b.position.x, b.position.z, this.us[i])
      let d = u - this.us[i]
      if (d > 0.5) d -= 1
      else if (d < -0.5) d += 1
      this.us[i] = u
      this.progress[i] += d
    }
  }

  /** 單船完賽 */
  private finishBoat(i: number, time: number): void {
    const b = this.ctx.boats[i]
    b.finished = true
    b.finishTime = time
    b.lap = TOTAL_LAPS
    this.updatePositions()
    this.ctx.events.emit('finish', { boat: i, time, position: b.racePosition })
    // 玩家完賽 → 其餘 AI 以當前節奏推算完成時間,賽事結束
    if (b.isPlayer && !this.raceOver) this.settleRace()
    // 所有船都自然完賽也結束
    if (!this.raceOver && this.ctx.boats.every((x) => x.finished)) {
      this.raceOver = true
      this.ctx.race.phase = 'finished'
      this.ctx.events.emit('race-finish')
    }
  }

  /** 玩家完賽後的結算:未完賽 AI 以當前平均節奏推算完成 */
  private settleRace(): void {
    this.raceOver = true
    const race = this.ctx.race
    for (const b of this.ctx.boats) {
      if (b.finished) continue
      const pace = Math.max(this.progress[b.index] / Math.max(race.raceTime, 1), 1e-4) // 圈/秒
      const remaining = Math.max(TOTAL_LAPS - this.progress[b.index], 0)
      b.finished = true
      b.finishTime = race.raceTime + remaining / pace
      b.lap = TOTAL_LAPS
    }
    this.updatePositions()
    for (const b of this.ctx.boats) {
      if (!b.isPlayer) this.ctx.events.emit('finish', { boat: b.index, time: b.finishTime, position: b.racePosition })
    }
    race.phase = 'finished'
    this.ctx.events.emit('race-finish')
  }

  /** 名次:完賽者依完賽時間,未完賽者依連續總進度 */
  private updatePositions(): void {
    const boats = this.ctx.boats
    this.order.sort((a, c) => {
      const A = boats[a]
      const C = boats[c]
      if (A.finished && C.finished) return A.finishTime - C.finishTime
      if (A.finished) return -1
      if (C.finished) return 1
      return C.totalProgress - A.totalProgress
    })
    for (let p = 0; p < this.order.length; p++) boats[this.order[p]].racePosition = p + 1
  }
}

const _tan = new THREE.Vector3()
