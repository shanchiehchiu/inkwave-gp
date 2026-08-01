/**
 * 極簡型別化事件匯流排。
 * 賽事/物理系統發事件,HUD 與音效系統訂閱 —— 避免子系統相互 import。
 */
export type GameEventName =
  | 'countdown-tick' // payload: 剩餘秒數(3,2,1,0=綠燈)
  | 'race-start'
  | 'gate-pass' // payload: { boat: number, gate: number }
  | 'lap-complete' // payload: { boat: number, lap: number, time: number }
  | 'wrong-way' // payload: { boat: number, wrong: boolean }
  | 'drift-start' // payload: { boat: number }
  | 'drift-end' // payload: { boat: number, charge: number }
  | 'boost-start' // payload: { boat: number }
  | 'land' // payload: { boat: number, impact: number }
  | 'finish' // payload: { boat: number, time: number, position: number }
  | 'race-finish' // 所有人完賽或玩家完賽後結算

export type EventHandler = (payload?: unknown) => void

export class EventBus {
  private handlers = new Map<GameEventName, Set<EventHandler>>()

  on(evt: GameEventName, cb: EventHandler): () => void {
    let set = this.handlers.get(evt)
    if (!set) {
      set = new Set()
      this.handlers.set(evt, set)
    }
    set.add(cb)
    return () => set!.delete(cb)
  }

  emit(evt: GameEventName, payload?: unknown): void {
    const set = this.handlers.get(evt)
    if (set) for (const cb of set) cb(payload)
  }

  clear(): void {
    this.handlers.clear()
  }
}
