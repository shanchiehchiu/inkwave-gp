import { PALETTE } from '../core/Palette'
import { courseCurve } from '../core/Course'
import type { GameContext } from '../core/Context'
import type { BoatState } from '../core/types'

/**
 * HUD(完整版)—— 全部手工 DOM + Canvas,賽璐璐手繪風。
 * API 契約:constructor(ctx) / update(dt)
 *
 * 佈局:
 *   右下:半圓速度錶盤(canvas)+ 大數字 km/h(噴射時變 hudAccent 並抖動)
 *   左上:LAP、名次(1st/2nd/…)、賽事計時與各圈 split
 *   左下:漂移蓄能/噴射條
 *   右上:小地圖(courseCurve 摺線 + 起點旗 + 四船色點)
 *   中央:倒數 3・2・1・GO!、WRONG WAY、過門小勾、單圈完成時間
 *   結算:race-finish 後的名次面板
 *   起跑前:操作說明小卡(race-start 後淡出)
 *
 * 所有演出動畫一律以 ctx.simTime 驅動(決定性、截圖可重現),不用 CSS 動畫時鐘。
 */

// ── 風格常數:斜切平行四邊形 + 墨線 + 紙色 ──
const INK = PALETTE.hudInk
const PAPER = PALETTE.hudPaper
const ACCENT = PALETTE.hudAccent
const DANGER = PALETTE.hudDanger
const GOOD = PALETTE.hudGood

/** 斜切面板共用樣式(手繪感:墨線描邊 + 硬陰影 + 斜切) */
function panelCss(extra = ''): string {
  return (
    `background:${PAPER};border:3px solid ${INK};` +
    `box-shadow:4px 4px 0 ${INK}33;transform:skewX(-8deg);` +
    extra
  )
}

/** 秒 → "m:ss.mmm" */
function fmtTime(t: number): string {
  if (!isFinite(t) || t < 0) t = 0
  const m = Math.floor(t / 60)
  const s = Math.floor(t % 60)
  const ms = Math.floor((t * 1000) % 1000)
  return `${m}:${String(s).padStart(2, '0')}.${String(ms).padStart(3, '0')}`
}

/** 名次序數:1st / 2nd / 3rd / 4th */
function ordinal(n: number): string {
  return n === 1 ? '1st' : n === 2 ? '2nd' : n === 3 ? '3rd' : `${n}th`
}

export class HUD {
  private ctx: GameContext
  private root: HTMLDivElement

  // ── 左上:圈數/名次/計時 ──
  private lapEl!: HTMLDivElement
  private posEl!: HTMLDivElement
  private timeEl!: HTMLDivElement
  private splitsEl!: HTMLDivElement

  // ── 右下:速度錶 ──
  private speedCanvas!: HTMLCanvasElement
  private speedCtx!: CanvasRenderingContext2D
  private speedNumEl!: HTMLDivElement
  private speedUnitEl!: HTMLDivElement

  // ── 左下:噴射蓄能條 ──
  private gaugeFill!: HTMLDivElement
  private gaugeLabel!: HTMLDivElement

  // ── 右上:小地圖 ──
  private mapCanvas!: HTMLCanvasElement
  private mapCtx!: CanvasRenderingContext2D
  private mapPts: { x: number; y: number }[] = []
  private mapScale = 1
  private mapOffX = 0
  private mapOffY = 0

  // ── 中央演出 ──
  private centerEl!: HTMLDivElement
  private toastEl!: HTMLDivElement
  private wrongEl!: HTMLDivElement

  // ── 結算與說明卡 ──
  private resultsEl!: HTMLDivElement
  private controlsEl!: HTMLDivElement

  // ── 版面群組(結算時要收掉的賽中元件)──
  private topLeftWrap!: HTMLDivElement
  private speedWrap!: HTMLDivElement
  private gaugeWrap!: HTMLDivElement

  // ── 演出狀態(全部以 simTime 記錄)──
  private centerShownAt = -99
  private centerText = ''
  private centerColor: string = PAPER
  private lastCountdownNum = -1
  private toastShownAt = -99
  private raceStartAt = -99
  private resultsShown = false
  private wrongWay = false

  // 快取上次寫入的 DOM 文字,避免每幀無謂改動
  private lastLapText = ''
  private lastPosText = ''
  private lastTimeText = ''
  private lastSplitsText = ''
  private lastSpeedText = ''

  private dpr: number

  /**
   * 重來一場:演出狀態歸零並收起所有覆蓋層。
   * 結算面板是 innerHTML 動態產生的,不清掉會整張殘留在新一場上面。
   */
  reset(): void {
    this.centerShownAt = -99
    this.centerText = ''
    this.centerColor = PAPER
    this.lastCountdownNum = -1
    this.toastShownAt = -99
    this.raceStartAt = -99
    this.resultsShown = false
    this.wrongWay = false
    this.lastLapText = ''
    this.lastPosText = ''
    this.lastTimeText = ''
    this.lastSplitsText = ''
    this.lastSpeedText = ''
    this.resultsEl.style.display = 'none'
    this.resultsEl.innerHTML = ''
    this.wrongEl.style.display = 'none'
    this.toastEl.style.display = 'none'
    this.centerEl.style.display = 'none'
    this.controlsEl.style.display = 'block'
    this.controlsEl.style.opacity = '1'
  }

  constructor(ctx: GameContext) {
    this.ctx = ctx
    this.dpr = Math.min(window.devicePixelRatio || 1, 2)
    const host = document.getElementById('hud-root')!
    this.root = document.createElement('div')
    this.root.style.cssText = 'position:absolute;inset:0;overflow:hidden;color:' + INK
    host.appendChild(this.root)

    this.buildTopLeft()
    this.buildSpeedometer()
    this.buildGauge()
    this.buildMinimap()
    this.buildCenter()
    this.buildResults()
    this.buildControls()

    // ── 事件訂閱 ──
    const ev = ctx.events
    ev.on('countdown-tick', (p) => {
      const n = typeof p === 'number' ? p : Math.ceil(this.ctx.race.countdown)
      this.showCountdown(n)
    })
    ev.on('race-start', () => {
      this.showCountdown(0)
      this.raceStartAt = this.ctx.simTime
    })
    ev.on('lap-complete', (p) => {
      const d = p as { boat: number; lap: number; time: number }
      if (d && d.boat === 0) this.showToast(`LAP ${d.lap}  ${fmtTime(d.time)}`, GOOD)
    })
    ev.on('gate-pass', (p) => {
      const d = p as { boat: number; gate: number }
      if (d && d.boat === 0) this.showToast('✓', ACCENT)
    })
    ev.on('wrong-way', (p) => {
      const d = p as { boat: number; wrong: boolean }
      if (d && d.boat === 0) this.wrongWay = d.wrong
    })
    ev.on('race-finish', () => this.showResults())
  }

  // ════════════════════════ DOM 建構 ════════════════════════

  /** 左上:LAP / 名次 / 計時 */
  private buildTopLeft(): void {
    const wrap = document.createElement('div')
    this.topLeftWrap = wrap
    wrap.style.cssText = 'position:absolute;left:26px;top:22px;display:flex;flex-direction:column;gap:8px;'

    // 名次大字(1st)
    this.posEl = document.createElement('div')
    this.posEl.style.cssText =
      `font-size:64px;font-weight:900;font-style:italic;line-height:1;color:${PAPER};` +
      `-webkit-text-stroke:2.5px ${INK};paint-order:stroke;text-shadow:4px 4px 0 ${INK}44;` +
      'letter-spacing:-2px;padding-left:4px;'
    wrap.appendChild(this.posEl)

    // LAP 面板
    const lapPanel = document.createElement('div')
    lapPanel.style.cssText = panelCss('display:inline-block;padding:5px 18px;width:max-content;')
    this.lapEl = document.createElement('div')
    this.lapEl.style.cssText =
      'transform:skewX(8deg);font-size:24px;font-weight:900;font-style:italic;letter-spacing:1px;'
    lapPanel.appendChild(this.lapEl)
    wrap.appendChild(lapPanel)

    // 計時面板
    const timePanel = document.createElement('div')
    timePanel.style.cssText = panelCss('display:inline-block;padding:4px 16px;width:max-content;')
    this.timeEl = document.createElement('div')
    this.timeEl.style.cssText =
      'transform:skewX(8deg);font-size:19px;font-weight:800;font-style:italic;font-variant-numeric:tabular-nums;'
    timePanel.appendChild(this.timeEl)
    wrap.appendChild(timePanel)

    // 各圈 split(小字)
    this.splitsEl = document.createElement('div')
    this.splitsEl.style.cssText =
      `font-size:14px;font-weight:700;font-style:italic;color:${PAPER};` +
      `text-shadow:1.5px 1.5px 0 ${INK};line-height:1.5;font-variant-numeric:tabular-nums;padding-left:6px;`
    wrap.appendChild(this.splitsEl)

    this.root.appendChild(wrap)
  }

  /** 右下:速度錶 —— 左側大數字、右側半圓錶盤,互不重疊 */
  private buildSpeedometer(): void {
    const wrap = document.createElement('div')
    this.speedWrap = wrap
    wrap.style.cssText = 'position:absolute;right:30px;bottom:22px;width:330px;height:150px;'

    this.speedCanvas = document.createElement('canvas')
    this.speedCanvas.width = 330 * this.dpr
    this.speedCanvas.height = 150 * this.dpr
    this.speedCanvas.style.cssText = 'position:absolute;inset:0;width:330px;height:150px;'
    this.speedCtx = this.speedCanvas.getContext('2d')!
    wrap.appendChild(this.speedCanvas)

    // 大數字(錶盤左側,右對齊貼近錶盤)
    this.speedNumEl = document.createElement('div')
    this.speedNumEl.style.cssText =
      `position:absolute;left:0;width:138px;bottom:44px;text-align:right;font-size:58px;` +
      `font-weight:900;font-style:italic;line-height:1;color:${PAPER};` +
      `-webkit-text-stroke:2.2px ${INK};paint-order:stroke;text-shadow:3px 3px 0 ${INK}55;` +
      'font-variant-numeric:tabular-nums;letter-spacing:-1px;'
    wrap.appendChild(this.speedNumEl)

    this.speedUnitEl = document.createElement('div')
    this.speedUnitEl.style.cssText =
      `position:absolute;left:0;width:138px;bottom:24px;text-align:right;font-size:15px;` +
      `font-weight:800;font-style:italic;color:${PAPER};text-shadow:1.5px 1.5px 0 ${INK};letter-spacing:2px;`
    this.speedUnitEl.textContent = 'km/h'
    wrap.appendChild(this.speedUnitEl)

    this.root.appendChild(wrap)
  }

  /** 左下:漂移蓄能 / 噴射條 */
  private buildGauge(): void {
    const wrap = document.createElement('div')
    this.gaugeWrap = wrap
    wrap.style.cssText = 'position:absolute;left:26px;bottom:26px;width:240px;'

    this.gaugeLabel = document.createElement('div')
    this.gaugeLabel.style.cssText =
      `font-size:15px;font-weight:900;font-style:italic;letter-spacing:2px;color:${PAPER};` +
      `text-shadow:1.5px 1.5px 0 ${INK};margin-bottom:4px;padding-left:4px;`
    this.gaugeLabel.textContent = 'BOOST'
    wrap.appendChild(this.gaugeLabel)

    const bar = document.createElement('div')
    bar.style.cssText = panelCss('height:22px;padding:3px;')
    this.gaugeFill = document.createElement('div')
    this.gaugeFill.style.cssText =
      `height:100%;width:0%;background:${GOOD};border-right:2px solid ${INK};` +
      'transition:none;'
    bar.appendChild(this.gaugeFill)
    wrap.appendChild(bar)

    this.root.appendChild(wrap)
  }

  /** 右上:小地圖 */
  private buildMinimap(): void {
    const SIZE = 190
    const wrap = document.createElement('div')
    wrap.style.cssText =
      `position:absolute;right:30px;top:22px;width:${SIZE}px;height:${SIZE}px;` +
      `background:${PAPER}D9;border:3px solid ${INK};box-shadow:4px 4px 0 ${INK}33;` +
      'transform:rotate(1.5deg);border-radius:6px;'
    this.mapCanvas = document.createElement('canvas')
    this.mapCanvas.width = SIZE * this.dpr
    this.mapCanvas.height = SIZE * this.dpr
    this.mapCanvas.style.cssText = `width:${SIZE}px;height:${SIZE}px;display:block;`
    this.mapCtx = this.mapCanvas.getContext('2d')!
    wrap.appendChild(this.mapCanvas)
    this.root.appendChild(wrap)

    // 賽道摺線取樣一次;世界 (x,z) → 地圖 (x,-z)(北朝上)
    const pts = courseCurve.getSpacedPoints(220)
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    for (const p of pts) {
      const mx = p.x
      const my = -p.z
      if (mx < minX) minX = mx
      if (mx > maxX) maxX = mx
      if (my < minY) minY = my
      if (my > maxY) maxY = my
    }
    const pad = 18
    const scale = Math.min((SIZE - pad * 2) / (maxX - minX), (SIZE - pad * 2) / (maxY - minY))
    this.mapScale = scale
    this.mapOffX = (SIZE - (maxX - minX) * scale) / 2 - minX * scale
    this.mapOffY = (SIZE - (maxY - minY) * scale) / 2 - minY * scale
    for (const p of pts) {
      this.mapPts.push({ x: p.x * scale + this.mapOffX, y: -p.z * scale + this.mapOffY })
    }
  }

  /** 中央:倒數 / WRONG WAY / toast */
  private buildCenter(): void {
    this.centerEl = document.createElement('div')
    this.centerEl.style.cssText =
      'position:absolute;left:0;right:0;top:26%;text-align:center;' +
      `font-size:150px;font-weight:900;font-style:italic;line-height:1;color:${PAPER};` +
      `-webkit-text-stroke:6px ${INK};paint-order:stroke;text-shadow:8px 8px 0 ${INK}40;` +
      'letter-spacing:-4px;will-change:transform,opacity;'
    this.root.appendChild(this.centerEl)

    this.toastEl = document.createElement('div')
    this.toastEl.style.cssText =
      'position:absolute;left:0;right:0;top:15%;text-align:center;' +
      `font-size:42px;font-weight:900;font-style:italic;color:${PAPER};` +
      `-webkit-text-stroke:2px ${INK};paint-order:stroke;text-shadow:4px 4px 0 ${INK}40;` +
      'font-variant-numeric:tabular-nums;will-change:transform,opacity;'
    this.root.appendChild(this.toastEl)

    this.wrongEl = document.createElement('div')
    this.wrongEl.style.cssText =
      'position:absolute;left:0;right:0;top:40%;text-align:center;display:none;' +
      `font-size:64px;font-weight:900;font-style:italic;color:${DANGER};` +
      `-webkit-text-stroke:3px ${INK};paint-order:stroke;text-shadow:5px 5px 0 ${INK}55;letter-spacing:2px;`
    this.wrongEl.textContent = 'WRONG WAY!'
    this.root.appendChild(this.wrongEl)
  }

  /** 結算面板(race-finish 顯示) */
  private buildResults(): void {
    this.resultsEl = document.createElement('div')
    this.resultsEl.style.cssText =
      'position:absolute;left:50%;top:50%;transform:translate(-50%,-52%) skewX(-4deg);display:none;' +
      `background:${PAPER};border:4px solid ${INK};box-shadow:8px 8px 0 ${INK}55;` +
      'padding:26px 36px 20px;min-width:520px;'
    this.root.appendChild(this.resultsEl)
  }

  /** 起跑前操作說明小卡 */
  private buildControls(): void {
    this.controlsEl = document.createElement('div')
    this.controlsEl.style.cssText =
      'position:absolute;left:50%;bottom:34px;transform:translateX(-50%) skewX(-6deg);' +
      `background:${PAPER}E6;border:3px solid ${INK};box-shadow:4px 4px 0 ${INK}33;` +
      'padding:10px 26px;font-size:16px;font-weight:800;font-style:italic;white-space:nowrap;'
    const key = (k: string) =>
      `<span style="display:inline-block;background:${INK};color:${PAPER};padding:1px 8px;margin:0 3px;` +
      `border-radius:4px;font-style:normal;">${k}</span>`
    this.controlsEl.innerHTML =
      `${key('W')}${key('A')}${key('S')}${key('D')} / ${key('↑')}${key('←')}${key('↓')}${key('→')} 駕駛&nbsp;&nbsp;` +
      `${key('Shift')} 漂移蓄能 → 放開噴射&nbsp;&nbsp;${key('R')} 重來&nbsp;&nbsp;${key('M')} 靜音`
    this.root.appendChild(this.controlsEl)
  }

  // ════════════════════════ 演出觸發 ════════════════════════

  /** 倒數大字(n=0 顯示 GO!) */
  private showCountdown(n: number): void {
    if (n === this.lastCountdownNum) return
    this.lastCountdownNum = n
    this.centerText = n > 0 ? String(n) : 'GO!'
    this.centerColor = n > 0 ? (n === 1 ? ACCENT : PAPER) : GOOD
    this.centerShownAt = this.ctx.simTime
  }

  private showToast(text: string, colorHex: string): void {
    this.toastEl.textContent = text
    this.toastEl.style.color = colorHex
    this.toastShownAt = this.ctx.simTime
  }

  /** 結算面板內容(race-finish 時建構一次) */
  private showResults(): void {
    if (this.resultsShown) return
    this.resultsShown = true
    const boats = [...this.ctx.boats].sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime
      if (a.finished !== b.finished) return a.finished ? -1 : 1
      return a.racePosition - b.racePosition
    })
    const bestOf = (b: BoatState) => (b.lapTimes.length ? fmtTime(Math.min(...b.lapTimes)) : '--:--')
    const totalOf = (b: BoatState) => (b.finished ? fmtTime(b.finishTime) : 'DNF')

    let rows = ''
    boats.forEach((b, i) => {
      const hl = b.isPlayer
        ? `background:${ACCENT};outline:2.5px solid ${INK};`
        : ''
      rows +=
        `<div style="display:flex;align-items:center;gap:14px;padding:7px 12px;margin:4px 0;${hl}">` +
        `<span style="font-size:26px;font-weight:900;width:52px;">${ordinal(i + 1)}</span>` +
        `<span style="display:inline-block;width:16px;height:16px;background:${b.hullColor};` +
        `border:2.5px solid ${INK};border-radius:50%;"></span>` +
        `<span style="font-size:22px;font-weight:900;flex:1;letter-spacing:1px;">${b.name}</span>` +
        `<span style="font-size:19px;font-weight:800;font-variant-numeric:tabular-nums;">${totalOf(b)}</span>` +
        `<span style="font-size:14px;font-weight:700;opacity:.65;font-variant-numeric:tabular-nums;width:96px;` +
        `text-align:right;">最快 ${bestOf(b)}</span>` +
        `</div>`
    })
    this.resultsEl.innerHTML =
      `<div style="transform:skewX(4deg);font-style:italic;">` +
      `<div style="font-size:38px;font-weight:900;letter-spacing:2px;border-bottom:3px solid ${INK};` +
      `padding-bottom:8px;margin-bottom:10px;">FINISH!</div>` +
      rows +
      `<div style="text-align:center;margin-top:14px;font-size:17px;font-weight:800;opacity:.8;">` +
      `按 <span style="background:${INK};color:${PAPER};padding:1px 9px;border-radius:4px;` +
      `font-style:normal;">R</span> 再來一場</div></div>`
    this.resultsEl.style.display = 'block'

    // 結算時收掉賽中元件(小地圖保留,當作背景風味)
    this.topLeftWrap.style.display = 'none'
    this.speedWrap.style.display = 'none'
    this.gaugeWrap.style.display = 'none'
    this.controlsEl.style.display = 'none'
    this.wrongEl.style.display = 'none'
    this.toastEl.style.display = 'none'
    this.centerEl.style.display = 'none'
    this.centerText = ''
    this.toastShownAt = -99
  }

  // ════════════════════════ 每幀更新 ════════════════════════

  update(_dt: number): void {
    const b = this.ctx.boats[0]
    const race = this.ctx.race
    const t = this.ctx.simTime

    // 倒數輪詢後援:即使 RaceManager 沒發 countdown-tick 事件也能演出
    if (race.phase === 'countdown') {
      // 減去微小 epsilon:避免 60Hz 累加的浮點誤差讓 2.0000001 被 ceil 成 3
      const n = Math.max(1, Math.ceil(race.countdown - 0.001))
      if (n !== this.lastCountdownNum) this.showCountdown(n)
    }
    // race-start 後援(事件遺漏時)
    if (race.phase === 'racing' && this.raceStartAt < 0) {
      this.raceStartAt = t
      this.showCountdown(0)
    }
    // 結算後援
    if (race.phase === 'finished' && !this.resultsShown) this.showResults()

    // 結算模式:只更新小地圖,其餘凍結
    if (this.resultsShown) {
      this.drawMinimap()
      return
    }

    this.updateTopLeft(b, race.raceTime)
    this.updateSpeed(b, t)
    this.updateGauge(b, t)
    this.drawMinimap()
    this.updateCenter(t)
    this.updateControlsCard(t)

    // WRONG WAY 閃爍(以 simTime 驅動,決定性;下限拉高避免看不見)
    const wrong = this.wrongWay || b.wrongWay
    if (wrong && race.phase === 'racing') {
      this.wrongEl.style.display = 'block'
      const blink = Math.sin(t * 9)
      this.wrongEl.style.opacity = blink > -0.3 ? '1' : '0.45'
      // 輕微脈動,增加急迫感
      this.wrongEl.style.transform = `scale(${(1 + Math.max(0, blink) * 0.06).toFixed(3)})`
    } else if (this.wrongEl.style.display !== 'none') {
      this.wrongEl.style.display = 'none'
    }
  }

  private updateTopLeft(b: BoatState, raceTime: number): void {
    const lapText = `LAP ${Math.min(b.lap, this.ctx.race.totalLaps)}/${this.ctx.race.totalLaps}`
    if (lapText !== this.lastLapText) {
      this.lastLapText = lapText
      this.lapEl.textContent = lapText
    }
    const posText = ordinal(b.racePosition)
    if (posText !== this.lastPosText) {
      this.lastPosText = posText
      this.posEl.textContent = posText
      // 名次顏色:第一名金色,其餘紙色
      this.posEl.style.color = b.racePosition === 1 ? ACCENT : PAPER
    }
    const timeText = fmtTime(raceTime)
    if (timeText !== this.lastTimeText) {
      this.lastTimeText = timeText
      this.timeEl.textContent = timeText
    }
    let splits = ''
    for (let i = 0; i < b.lapTimes.length; i++) splits += `L${i + 1}  ${fmtTime(b.lapTimes[i])}\n`
    if (splits !== this.lastSplitsText) {
      this.lastSplitsText = splits
      this.splitsEl.innerText = splits
    }
  }

  /** 右下速度錶:半圓錶盤 + 指針 + 大數字 */
  private updateSpeed(b: BoatState, t: number): void {
    const kmh = Math.max(0, Math.round(b.speed * 3.6))
    const boosting = b.boostTimer > 0

    const g = this.speedCtx
    const d = this.dpr
    const W = 330 * d
    const H = 150 * d
    // 錶盤在右側,與左側大數字分離
    const cx = W - 92 * d
    const cy = H - 32 * d
    const R = 84 * d
    g.clearRect(0, 0, W, H)

    // 錶盤底:半圓紙面 + 墨線外框
    g.beginPath()
    g.arc(cx, cy, R, Math.PI, 0)
    g.closePath()
    g.fillStyle = PAPER + 'E0'
    g.fill()
    g.lineWidth = 3.5 * d
    g.strokeStyle = INK
    g.stroke()

    // 高速紅區(140~180 km/h 弧段;噴射時整段轉金色)
    const MAXV = 180
    const angOf = (v: number) => Math.PI + (Math.min(v, MAXV) / MAXV) * Math.PI
    g.beginPath()
    g.arc(cx, cy, R - 8 * d, angOf(140), angOf(MAXV))
    g.lineWidth = 9 * d
    g.strokeStyle = boosting ? ACCENT : DANGER
    g.stroke()

    // 刻度:每 20 km/h 一長刻,每 10 一短刻(墨線)
    g.strokeStyle = INK
    for (let v = 0; v <= MAXV; v += 10) {
      const a = angOf(v)
      const big = v % 20 === 0
      const r0 = R - (big ? 17 : 11) * d
      const r1 = R - 3.5 * d
      g.beginPath()
      g.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0)
      g.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1)
      g.lineWidth = (big ? 3 : 1.6) * d
      g.stroke()
    }
    // 刻度數字(每 60;放在刻度內側,不會被畫布裁切)
    g.fillStyle = INK
    g.font = `italic 900 ${11.5 * d}px "Avenir Next", Futura, sans-serif`
    g.textAlign = 'center'
    g.textBaseline = 'middle'
    for (let v = 0; v <= MAXV; v += 60) {
      const a = angOf(v)
      const rr = R - 29 * d
      g.fillText(String(v), cx + Math.cos(a) * rr, cy + Math.sin(a) * rr - 2 * d)
    }

    // 指針(速度值本身已由物理平滑)
    const a = angOf(kmh)
    g.beginPath()
    g.moveTo(cx + Math.cos(a + Math.PI / 2) * 4.5 * d, cy + Math.sin(a + Math.PI / 2) * 4.5 * d)
    g.lineTo(cx + Math.cos(a) * (R - 22 * d), cy + Math.sin(a) * (R - 22 * d))
    g.lineTo(cx + Math.cos(a - Math.PI / 2) * 4.5 * d, cy + Math.sin(a - Math.PI / 2) * 4.5 * d)
    g.closePath()
    g.fillStyle = boosting ? ACCENT : DANGER
    g.fill()
    g.lineWidth = 2 * d
    g.strokeStyle = INK
    g.stroke()
    // 針軸
    g.beginPath()
    g.arc(cx, cy, 7 * d, 0, Math.PI * 2)
    g.fillStyle = INK
    g.fill()
    g.beginPath()
    g.arc(cx, cy, 3 * d, 0, Math.PI * 2)
    g.fillStyle = PAPER
    g.fill()

    // 大數字:噴射時變 accent 並抖動(simTime 驅動,決定性)
    const numText = String(kmh)
    if (numText !== this.lastSpeedText) {
      this.lastSpeedText = numText
      this.speedNumEl.textContent = numText
    }
    if (boosting) {
      this.speedNumEl.style.color = ACCENT
      const jx = Math.sin(t * 47) * 2.5
      const jy = Math.sin(t * 53 + 1.3) * 2
      this.speedNumEl.style.transform = `translate(${jx}px,${jy}px) scale(1.08)`
    } else {
      this.speedNumEl.style.color = PAPER
      this.speedNumEl.style.transform = ''
    }
  }

  /** 左下噴射條:漂移蓄能(綠→滿檔金)/ 噴射消耗(金) */
  private updateGauge(b: BoatState, t: number): void {
    let frac: number
    let color: string
    let label: string
    if (b.boostTimer > 0) {
      // 噴射中:條以 boostTimer 消耗(假設滿噴 ~1.6s,夾限顯示)
      frac = Math.min(1, b.boostTimer / 1.6)
      color = ACCENT
      label = 'BOOST!!'
    } else {
      frac = Math.min(1, b.driftCharge)
      const full = frac >= 0.995
      // 滿檔時金色脈動提示「可以放了」
      color = full ? (Math.sin(t * 12) > 0 ? ACCENT : GOOD) : GOOD
      label = b.drifting ? 'DRIFT…' : 'BOOST'
    }
    this.gaugeFill.style.width = `${(frac * 100).toFixed(1)}%`
    this.gaugeFill.style.background = color
    this.gaugeFill.style.borderRight = frac > 0.01 ? `2px solid ${INK}` : 'none'
    if (this.gaugeLabel.textContent !== label) this.gaugeLabel.textContent = label
  }

  /** 右上小地圖:賽道摺線 + 起點旗 + 四船色點 */
  private drawMinimap(): void {
    const g = this.mapCtx
    const d = this.dpr
    const SIZE = 190 * d
    g.clearRect(0, 0, SIZE, SIZE)
    g.save()
    g.scale(d, d)

    // 賽道:外墨線 + 內紙路
    g.beginPath()
    g.moveTo(this.mapPts[0].x, this.mapPts[0].y)
    for (let i = 1; i < this.mapPts.length; i++) g.lineTo(this.mapPts[i].x, this.mapPts[i].y)
    g.closePath()
    g.lineJoin = 'round'
    g.lineCap = 'round'
    g.strokeStyle = INK
    g.lineWidth = 7
    g.stroke()
    g.strokeStyle = PALETTE.waterCrest
    g.lineWidth = 3.5
    g.stroke()

    // 起點旗標(賽道 u=0 處):方格旗要一眼可辨
    const s0 = this.mapPts[0]
    g.strokeStyle = INK
    g.lineWidth = 2.5
    g.beginPath()
    g.moveTo(s0.x, s0.y)
    g.lineTo(s0.x, s0.y - 17)
    g.stroke()
    g.fillStyle = PAPER
    g.fillRect(s0.x, s0.y - 17, 13, 9)
    g.fillStyle = INK
    g.fillRect(s0.x, s0.y - 17, 4.33, 4.5)
    g.fillRect(s0.x + 8.66, s0.y - 17, 4.33, 4.5)
    g.fillRect(s0.x + 4.33, s0.y - 12.5, 4.33, 4.5)
    g.lineWidth = 2
    g.strokeRect(s0.x, s0.y - 17, 13, 9)

    // 四船色點(AI 先畫、玩家最後蓋在上面)
    for (let i = this.ctx.boats.length - 1; i >= 0; i--) {
      const bt = this.ctx.boats[i]
      const x = bt.position.x * this.mapScale + this.mapOffX
      const y = -bt.position.z * this.mapScale + this.mapOffY
      const r = bt.isPlayer ? 6 : 4
      g.beginPath()
      g.arc(x, y, r, 0, Math.PI * 2)
      g.fillStyle = bt.hullColor
      g.fill()
      g.lineWidth = bt.isPlayer ? 2.5 : 1.8
      g.strokeStyle = bt.isPlayer ? '#FFFFFF' : INK
      g.stroke()
    }
    g.restore()
  }

  /** 中央大字:彈跳進場 → 停留 → 縮小淡出(全部 simTime 驅動) */
  private updateCenter(t: number): void {
    const age = t - this.centerShownAt
    const life = this.centerText === 'GO!' ? 1.1 : 0.95
    if (age < 0 || age > life || !this.centerText) {
      if (this.centerEl.style.display !== 'none') this.centerEl.style.display = 'none'
      // toast 也在這裡一併處理
    } else {
      this.centerEl.style.display = 'block'
      this.centerEl.textContent = this.centerText
      this.centerEl.style.color = this.centerColor
      // 彈跳:過衝縮放(1.55 → 0.92 → 1),用簡諧衰減近似「果凍感」
      let s: number
      const inT = 0.22
      if (age < inT) {
        const p = age / inT
        s = 1.55 - 0.55 * p * p * (3 - 2 * p) // 1.55 → 1 快速收
        s += Math.sin(p * Math.PI) * 0.06
      } else {
        const p = (age - inT) / (life - inT)
        s = 1 + Math.sin(p * 9) * 0.045 * (1 - p) // 餘震
      }
      const fade = age > life - 0.2 ? (life - age) / 0.2 : 1
      this.centerEl.style.transform = `scale(${s.toFixed(3)})`
      this.centerEl.style.opacity = fade.toFixed(2)
    }

    // toast(過門勾、單圈時間):上浮 + 淡出
    const ta = t - this.toastShownAt
    const tlife = 1.4
    if (ta < 0 || ta > tlife) {
      if (this.toastEl.style.display !== 'none') this.toastEl.style.display = 'none'
    } else {
      this.toastEl.style.display = 'block'
      const rise = Math.min(1, ta / 0.25)
      const fade = ta > tlife - 0.35 ? (tlife - ta) / 0.35 : 1
      this.toastEl.style.transform = `translateY(${(1 - rise) * 18 - ta * 8}px) scale(${0.85 + rise * 0.15})`
      this.toastEl.style.opacity = fade.toFixed(2)
    }
  }

  /** 操作說明卡:起跑前顯示,race-start 後 1 秒淡出 */
  private updateControlsCard(t: number): void {
    if (this.raceStartAt < 0) {
      this.controlsEl.style.opacity = '1'
      this.controlsEl.style.display = 'block'
      return
    }
    const age = t - this.raceStartAt
    if (age > 1.2) {
      if (this.controlsEl.style.display !== 'none') this.controlsEl.style.display = 'none'
    } else {
      this.controlsEl.style.opacity = Math.max(0, 1 - age / 1.2).toFixed(2)
    }
  }
}
