import { nearestCourseU, coursePointAt, courseTangentAt } from '../core/Course'
import { TOTAL_LAPS } from '../core/Context'
import type { GameContext } from '../core/Context'
import * as THREE from 'three'

/**
 * 【暫時版】賽事管理 —— 倒數與簡易 AI 直線追線。
 * 完整版(賽事子系統)契約相同,將實作:
 *   - 發光賽道緞帶(騎波起伏)、浮動檢查門、浮標
 *   - 圈數/檢查點/逆向偵測、名次排序、完賽結算
 *   - 三種個性 AI(前瞻轉向、橡皮筋、避碰、犯錯)
 * API 契約:constructor(ctx) / update(dt)(在物理步前呼叫,寫入 AI 船的輸入)
 */
export class RaceManager {
  private ctx: GameContext
  private us: number[] = []

  constructor(ctx: GameContext) {
    this.ctx = ctx
    ctx.race.phase = 'countdown'
    ctx.race.countdown = 3
    ctx.race.totalLaps = TOTAL_LAPS
    for (const b of ctx.boats) this.us.push(nearestCourseU(b.position.x, b.position.z))
  }

  update(dt: number): void {
    const race = this.ctx.race
    if (race.phase === 'countdown') {
      race.countdown -= dt
      if (race.countdown <= 0) {
        race.phase = 'racing'
        this.ctx.events.emit('race-start')
      }
      return
    }
    if (race.phase !== 'racing') return
    race.raceTime += dt

    // 暫時版 AI:追賽道前方 25m 的點
    for (const b of this.ctx.boats) {
      if (b.isPlayer) continue
      const u = nearestCourseU(b.position.x, b.position.z, this.us[b.index])
      this.us[b.index] = u
      b.totalProgress = u
      const target = coursePointAt(u + 25 / 1500, _p)
      const fwd = _f.set(0, 0, 1).applyQuaternion(b.quaternion)
      const to = _t.set(target.x - b.position.x, 0, target.z - b.position.z).normalize()
      const cross = fwd.x * to.z - fwd.z * to.x
      b.steer = THREE.MathUtils.clamp(cross * 2.5, -1, 1)
      b.throttle = 0.82
      void courseTangentAt
    }
  }
}

const _p = new THREE.Vector3()
const _f = new THREE.Vector3()
const _t = new THREE.Vector3()
