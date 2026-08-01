import type { GameContext } from '../core/Context'

/**
 * 【暫時版】音效 —— 靜默占位。
 * 完整版(音效子系統)契約相同,將以 Web Audio 合成:
 *   引擎音(隨 RPM 變調的振盪器堆疊)、水聲白噪(隨速度)、
 *   落水悶擊、起跑喇叭、漂移嘶聲、噴射、過門提示、完賽旋律。
 * API 契約:constructor(ctx) / update(dt) / setMuted(m)
 * 注意:AudioContext 必須在第一次使用者手勢後才 resume(瀏覽器政策);
 * 測試模式(ctx.testMode)下完全不建立 AudioContext。
 */
export class AudioSystem {
  private ctx: GameContext
  private muted = false

  constructor(ctx: GameContext) {
    this.ctx = ctx
  }

  setMuted(m: boolean): void {
    this.muted = m
  }

  isMuted(): boolean {
    return this.muted
  }

  update(_dt: number): void {
    void this.ctx
  }
}
