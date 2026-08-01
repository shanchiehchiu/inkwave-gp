import * as THREE from 'three'
import type { GameContext } from '../core/Context'
import { OceanSurface } from './OceanSurface'
import { WakeRibbons } from './WakeRibbons'
import { SprayParticles } from './SprayParticles'

/**
 * 海面系統總管 —— API 契約:constructor(ctx) / update(dt) / root。
 *
 * 組成(draw call 預算:水面本體 1、緞帶 1、粒子 1):
 *   - OceanSurface:無限放射狀網格 + 賽璐璐水色/波峰泡沫/船環/sparkle shader
 *   - WakeRibbons:四船尾流緞帶(合併單一幾何)
 *   - SprayParticles:落水與漂移水花(InstancedMesh)
 *
 * 船體泡沫環的 (x, z, 強度, 半徑) 由本類每幀寫入 uniform:
 * 強度隨速度增強、空中歸零(帶平滑,避免瞬間彈跳)。
 */
export class Ocean {
  readonly root = new THREE.Group()
  private ctx: GameContext
  private surface: OceanSurface
  private wake: WakeRibbons
  private spray: SprayParticles
  /** 每艘船泡沫環強度的平滑值 */
  private ringStrength = new Float32Array(4)
  /** 每艘船最後觸水位置(滯空時環留在原地衰減,不跟著船飛) */
  private ringX = new Float32Array(4)
  private ringZ = new Float32Array(4)
  private lastSim: number

  constructor(ctx: GameContext) {
    this.ctx = ctx
    this.lastSim = ctx.simTime
    this.surface = new OceanSurface()
    this.wake = new WakeRibbons(ctx)
    this.spray = new SprayParticles(ctx)
    this.root.add(this.surface.mesh, this.wake.mesh, this.spray.mesh)

    // 落水事件 → 水花爆發(事件在物理步內發出,快進時也不漏接)
    ctx.events.on('land', (payload) => {
      const p = payload as { boat: number; impact: number }
      if (p && typeof p.boat === 'number') this.spray.burstLand(p.boat, p.impact ?? 0.5)
    })
  }

  /** 重來一場:泡沫環、尾流、水花全部歸零 */
  reset(): void {
    this.ringStrength.fill(0)
    this.ringX.fill(0)
    this.ringZ.fill(0)
    this.lastSim = this.ctx.simTime
    for (const u of this.surface.boatUniform) u.set(0, 0, 0, 0)
    this.wake.reset()
    this.spray.reset()
  }

  update(dt: number): void {
    const t = this.ctx.simTime

    // 截圖工具的決定性快進(advanceTo)不會呼叫表演層:
    // 偵測到模擬時間跳躍時,回填尾流與漂移水花,讓截圖忠實反映遊玩畫面。
    const jumped = t - this.lastSim > 0.5
    if (jumped) {
      this.wake.backfill()
      this.spray.backfillDrift()
    }
    this.lastSim = t

    // ── 船體泡沫環 uniform ──
    const boats = this.ctx.boats
    for (let i = 0; i < 4; i++) {
      const u = this.surface.boatUniform[i]
      const boat = boats[i]
      if (!boat) {
        u.z = 0
        continue
      }
      // 靜止/慢速時幾乎無泡沫,速度夠快才浮現(避免糊成一片靜態色塊)
      const target = Math.min(Math.max(boat.speed - 1.2, 0) * 0.07, 1.1)
      if (boat.airborne) {
        if (jumped) {
          // 快進後滯空:最後觸水點未知,以船正下方近似、給殘餘強度
          this.ringX[i] = boat.position.x
          this.ringZ[i] = boat.position.z
          this.ringStrength[i] = target * 0.55
        } else {
          // 滯空:環留在最後觸水點,原地慢速消散(跳浪的節奏感)
          this.ringStrength[i] *= Math.max(0, 1 - dt * 1.6)
        }
      } else {
        this.ringX[i] = boat.position.x
        this.ringZ[i] = boat.position.z
        // 觸水:快速吸附到目標強度(快進時直接吸附)
        const smooth = jumped ? 1 : Math.min(1, dt * 8)
        this.ringStrength[i] += (target - this.ringStrength[i]) * smooth
      }
      u.set(
        this.ringX[i],
        this.ringZ[i],
        this.ringStrength[i],
        1.15 + Math.min(boat.speed * 0.035, 0.85) // 半徑隨速度略增;收得很緊,否則會變成船坐在一灘白色顏料上
      )
    }

    const cam = this.ctx.camera.position
    this.surface.update(t, cam.x, cam.z)
    this.wake.update(dt)
    this.spray.update(dt)
  }
}
