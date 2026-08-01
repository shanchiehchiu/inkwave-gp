import * as THREE from 'three'
import type { GameContext } from '../core/Context'

/**
 * 【暫時版】後製管線 —— 目前直接渲染。
 * 完整版(渲染子系統)契約相同,將實作:
 *   EffectComposer + 法線/深度預繪 + Sobel 邊緣偵測(畫內部墨線)
 *   + 輕微色階/暈影,與反轉外殼描邊互補而不重疊。
 * API 契約:constructor(ctx) / setSize(w, h, pixelRatio) / render(dt)
 */
export class PostPipeline {
  private ctx: GameContext

  constructor(ctx: GameContext) {
    this.ctx = ctx
  }

  setSize(w: number, h: number, pixelRatio: number): void {
    this.ctx.renderer.setPixelRatio(pixelRatio)
    this.ctx.renderer.setSize(w, h, false)
  }

  render(_dt: number): void {
    this.ctx.renderer.render(this.ctx.scene, this.ctx.camera)
  }
}
