import type { GameContext } from '../core/Context'

/**
 * 【暫時版】HUD —— 只顯示速度與倒數。
 * 完整版(HUD 子系統)契約相同,將實作賽璐璐風格的:
 *   速度表、圈數、名次、分段計時、噴射量表、小地圖(賽道線+四船光點)、
 *   倒數演出、逆向警告、結算畫面。全部手工 DOM/Canvas,不用預設樣式。
 * API 契約:constructor(ctx) / update(dt)
 */
export class HUD {
  private ctx: GameContext
  private el: HTMLDivElement

  constructor(ctx: GameContext) {
    this.ctx = ctx
    const root = document.getElementById('hud-root')!
    this.el = document.createElement('div')
    this.el.style.cssText =
      'position:absolute;left:24px;bottom:24px;color:#FFF9EC;font-size:28px;font-weight:800;text-shadow:0 2px 0 #16214A;'
    root.appendChild(this.el)
  }

  update(_dt: number): void {
    const b = this.ctx.boats[0]
    const race = this.ctx.race
    const kmh = Math.round(b.speed * 3.6)
    const cd = race.phase === 'countdown' ? ` ⏱ ${Math.ceil(race.countdown)}` : ''
    this.el.textContent = `${kmh} km/h${cd}`
  }
}
