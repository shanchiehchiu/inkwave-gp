/**
 * 鍵盤輸入層。
 * 輸出的是「意圖軸」而非原始按鍵:油門 [0,1]、轉向 [-1,1]、漂移布林。
 * 測試模式下可用 setOverride() 由截圖工具直接注入輸入。
 */
export interface InputState {
  /** 油門 0~1 */
  throttle: number
  /** 煞車/倒退 0~1 */
  brake: number
  /** 轉向 -1(左)~ 1(右) */
  steer: number
  /** 漂移鍵按住中 */
  drift: boolean
  /** 本幀是否按下確認(Enter/Space) */
  confirmPressed: boolean
  /** 本幀是否按下重新開始(R) */
  restartPressed: boolean
  /** 本幀是否按下靜音切換(M) */
  mutePressed: boolean
}

export class Input {
  private keys = new Set<string>()
  private pressedThisFrame = new Set<string>()
  private override: Partial<InputState> | null = null

  readonly state: InputState = {
    throttle: 0,
    brake: 0,
    steer: 0,
    drift: false,
    confirmPressed: false,
    restartPressed: false,
    mutePressed: false,
  }

  constructor() {
    window.addEventListener('keydown', (e) => {
      // 避免方向鍵捲動頁面
      if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', ' '].includes(e.key)) e.preventDefault()
      if (!this.keys.has(e.code)) this.pressedThisFrame.add(e.code)
      this.keys.add(e.code)
    })
    window.addEventListener('keyup', (e) => this.keys.delete(e.code))
    window.addEventListener('blur', () => this.keys.clear())
  }

  /** 截圖/測試模式:直接覆寫輸入軸(null 恢復鍵盤控制) */
  setOverride(o: Partial<InputState> | null): void {
    this.override = o
  }

  /** 每幀開頭呼叫一次 */
  update(): void {
    const k = this.keys
    const s = this.state
    s.throttle = k.has('KeyW') || k.has('ArrowUp') ? 1 : 0
    s.brake = k.has('KeyS') || k.has('ArrowDown') ? 1 : 0
    const left = k.has('KeyA') || k.has('ArrowLeft') ? 1 : 0
    const right = k.has('KeyD') || k.has('ArrowRight') ? 1 : 0
    s.steer = right - left
    s.drift = k.has('ShiftLeft') || k.has('ShiftRight') || k.has('Space')
    s.confirmPressed = this.pressedThisFrame.has('Enter') || this.pressedThisFrame.has('Space')
    s.restartPressed = this.pressedThisFrame.has('KeyR')
    s.mutePressed = this.pressedThisFrame.has('KeyM')
    this.pressedThisFrame.clear()

    if (this.override) Object.assign(s, this.override)
  }
}
