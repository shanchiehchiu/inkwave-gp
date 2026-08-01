import type { GameContext } from '../core/Context'
import { Rng } from '../core/Rng'

/**
 * 音效系統(完整版)—— 全 Web Audio 即時合成,零外部資產。
 * API 契約:constructor(ctx) / update(dt) / setMuted(m)
 *
 * 架構:
 *   引擎:2 個失諧鋸齒振盪器 → 低通 → 引擎增益(音高隨 RPM;噴射 +30% 音高與亮度;
 *          怠速時 LFO 調變增益產生「噗噗」聲)
 *   水聲:粉紅噪聲(Paul Kellet 多段濾波白噪)→ 低通 → 增益隨速度;
 *          漂移時另走高通支路產生嘶聲
 *   事件音:落水悶擊 / 起跑喇叭(三短一長)/ 過門琶音 / 噴射 whoosh / 完賽五聲音階旋律
 *   主鏈:master 增益 → DynamicsCompressor(防爆音)→ destination
 *
 * 政策:
 *   - ctx.testMode 時「完全不建立」AudioContext(截圖決定性、無自動播放問題),
 *     但仍每幀計算引擎頻率/增益等目標值並匯出到 window.__AUDIO_DEBUG__ 供驗證。
 *   - 非測試模式:首次使用者手勢(pointerdown/keydown)才建立並 resume。
 *   - 噪聲緩衝用「本地種子」的 Rng(不消耗 ctx.rng,避免擾動其他系統的決定性序列)。
 */

/** 匯出給驗證工具讀取的即時數值 */
interface AudioDebugInfo {
  rpm: number
  engineFreq: number
  engineGain: number
  waterGain: number
  hissGain: number
  boosting: boolean
  muted: boolean
  contextState: string
}

declare global {
  interface Window {
    __AUDIO_DEBUG__?: AudioDebugInfo
  }
}

export class AudioSystem {
  private ctx: GameContext
  private muted = false

  private ac: AudioContext | null = null
  private master: GainNode | null = null

  // ── 引擎鏈 ──
  private engOsc1: OscillatorNode | null = null
  private engOsc2: OscillatorNode | null = null
  private engFilter: BiquadFilterNode | null = null
  private engGain: GainNode | null = null
  private lfoDepth: GainNode | null = null

  // ── 水聲鏈 ──
  private waterGain: GainNode | null = null
  private hissGain: GainNode | null = null
  /** 常駐粉紅噪聲緩衝(水聲循環與事件爆點共用) */
  private noiseBuffer: AudioBuffer | null = null

  // ── 平滑狀態(JS 端做指數平滑,再寫入 AudioParam)──
  private rpmSmooth = 0
  private lastHornNum = -99

  /** 匯出用除錯數值(單一物件重複使用,零 GC) */
  private debug: AudioDebugInfo = {
    rpm: 0,
    engineFreq: 0,
    engineGain: 0,
    waterGain: 0,
    hissGain: 0,
    boosting: false,
    muted: false,
    contextState: 'none',
  }

  constructor(ctx: GameContext) {
    this.ctx = ctx
    window.__AUDIO_DEBUG__ = this.debug

    if (!ctx.testMode) {
      // 首次手勢才建立 AudioContext(瀏覽器自動播放政策)
      const init = () => {
        if (!this.ac) this.initAudio()
      }
      window.addEventListener('pointerdown', init, { once: true })
      window.addEventListener('keydown', init, { once: true })
    }

    // 事件訂閱(未建立 AudioContext 時各 handler 自動 no-op)
    const ev = ctx.events
    ev.on('land', (p) => {
      const d = p as { boat: number; impact: number }
      if (d && d.boat === 0) this.playLand(Math.min(1, Math.max(0, d.impact)))
    })
    ev.on('countdown-tick', (p) => {
      const n = typeof p === 'number' ? p : Math.ceil(this.ctx.race.countdown)
      this.playHorn(n)
    })
    ev.on('race-start', () => this.playHorn(0))
    ev.on('gate-pass', (p) => {
      const d = p as { boat: number }
      if (d && d.boat === 0) this.playGateChime()
    })
    ev.on('boost-start', (p) => {
      const d = p as { boat: number }
      if (d && d.boat === 0) this.playWhoosh()
    })
    ev.on('finish', (p) => {
      const d = p as { boat: number }
      if (d && d.boat === 0) this.playFinishMelody()
    })
  }

  /**
   * 重來一場:重置喇叭去重狀態,讓新一輪倒數的 3/2/1 能重新發聲。
   * 刻意不動 AudioContext 與靜音狀態 —— 重建會失去使用者手勢授權,
   * 靜音是使用者偏好、不該被重來一場清掉。
   */
  reset(): void {
    this.lastHornNum = -99
    this.rpmSmooth = 0
  }

  setMuted(m: boolean): void {
    this.muted = m
    if (this.ac && this.master) {
      // 快速斜坡到目標音量,避免爆音
      this.master.gain.setTargetAtTime(m ? 0 : 0.85, this.ac.currentTime, 0.03)
    }
  }

  isMuted(): boolean {
    return this.muted
  }

  // ════════════════════════ 音訊圖建構 ════════════════════════

  private initAudio(): void {
    const ac = new AudioContext()
    this.ac = ac
    if (ac.state === 'suspended') void ac.resume()

    // 主鏈:master → 壓縮器 → 輸出
    const compressor = ac.createDynamicsCompressor()
    compressor.threshold.value = -14
    compressor.knee.value = 18
    compressor.ratio.value = 8
    compressor.attack.value = 0.004
    compressor.release.value = 0.2
    compressor.connect(ac.destination)

    this.master = ac.createGain()
    this.master.gain.value = this.muted ? 0 : 0.85
    this.master.connect(compressor)

    // ── 引擎:2 失諧鋸齒 → 低通 → 增益 ──
    this.engFilter = ac.createBiquadFilter()
    this.engFilter.type = 'lowpass'
    this.engFilter.frequency.value = 600
    this.engFilter.Q.value = 1.2

    this.engGain = ac.createGain()
    this.engGain.gain.value = 0
    this.engFilter.connect(this.engGain)
    this.engGain.connect(this.master)

    this.engOsc1 = ac.createOscillator()
    this.engOsc1.type = 'sawtooth'
    this.engOsc1.frequency.value = 55
    this.engOsc2 = ac.createOscillator()
    this.engOsc2.type = 'sawtooth'
    this.engOsc2.frequency.value = 55 * 1.011 // 失諧:約 +19 音分,厚實引擎感
    this.engOsc1.connect(this.engFilter)
    this.engOsc2.connect(this.engFilter)
    this.engOsc1.start()
    this.engOsc2.start()

    // 怠速 LFO「噗噗」:低頻正弦調變引擎增益
    const lfo = ac.createOscillator()
    lfo.type = 'sine'
    lfo.frequency.value = 9
    this.lfoDepth = ac.createGain()
    this.lfoDepth.gain.value = 0
    lfo.connect(this.lfoDepth)
    this.lfoDepth.connect(this.engGain.gain)
    lfo.start()

    // ── 水聲:粉紅噪聲循環緩衝(生成一次,事件音共用)──
    this.noiseBuffer = this.makePinkNoiseBuffer(ac)
    const noiseSrc = ac.createBufferSource()
    noiseSrc.buffer = this.noiseBuffer
    noiseSrc.loop = true

    const waterFilter = ac.createBiquadFilter()
    waterFilter.type = 'lowpass'
    waterFilter.frequency.value = 850
    this.waterGain = ac.createGain()
    this.waterGain.gain.value = 0
    noiseSrc.connect(waterFilter)
    waterFilter.connect(this.waterGain)
    this.waterGain.connect(this.master)

    // 漂移嘶聲:同一噪聲源走高通支路
    const hissFilter = ac.createBiquadFilter()
    hissFilter.type = 'highpass'
    hissFilter.frequency.value = 3200
    this.hissGain = ac.createGain()
    this.hissGain.gain.value = 0
    noiseSrc.connect(hissFilter)
    hissFilter.connect(this.hissGain)
    this.hissGain.connect(this.master)

    noiseSrc.start()
  }

  /** 粉紅噪聲緩衝(Paul Kellet 多段一階濾波白噪;本地種子 Rng 決定性) */
  private makePinkNoiseBuffer(ac: AudioContext): AudioBuffer {
    const len = ac.sampleRate * 2
    const buf = ac.createBuffer(1, len, ac.sampleRate)
    const data = buf.getChannelData(0)
    const rng = new Rng(0x1eaf777) // 本地固定種子,不消耗 ctx.rng 的序列
    let b0 = 0
    let b1 = 0
    let b2 = 0
    let b3 = 0
    let b4 = 0
    let b5 = 0
    let b6 = 0
    for (let i = 0; i < len; i++) {
      const white = rng.next() * 2 - 1
      b0 = 0.99886 * b0 + white * 0.0555179
      b1 = 0.99332 * b1 + white * 0.0750759
      b2 = 0.969 * b2 + white * 0.153852
      b3 = 0.8665 * b3 + white * 0.3104856
      b4 = 0.55 * b4 + white * 0.5329522
      b5 = -0.7616 * b5 - white * 0.016898
      data[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.11
      b6 = white * 0.115926
    }
    return buf
  }

  // ════════════════════════ 每幀更新 ════════════════════════

  update(dt: number): void {
    // M 鍵靜音切換(Input 契約欄位;不需改 Game.ts)
    if (this.ctx.input.state.mutePressed) this.setMuted(!this.muted)

    const b = this.ctx.boats[0]
    const boosting = b.boostTimer > 0
    const speedN = Math.min(1, Math.max(0, b.speed / 40))

    // ── RPM 模型:速度為主、油門補一點瞬時反應;噴射 +30% ──
    let rpmTarget = 0.14 + speedN * 0.68 + b.throttle * 0.18
    if (boosting) rpmTarget *= 1.3
    rpmTarget = Math.min(1.35, rpmTarget)
    this.rpmSmooth += (rpmTarget - this.rpmSmooth) * (1 - Math.exp(-dt * 5))
    const rpm = this.rpmSmooth

    const engineFreq = 48 + rpm * 132 // 48 ~ 226 Hz
    const engineGain = 0.10 + rpm * 0.14
    const waterGain = speedN * 0.30 + (b.airborne ? -speedN * 0.22 : 0) // 滯空時水聲驟減
    const hissGain = b.drifting ? 0.05 + Math.min(1, b.slipSpeed / 8) * 0.10 : 0

    // 匯出除錯數值(測試模式也要,供 page evaluate 驗證)
    const dbg = this.debug
    dbg.rpm = rpm
    dbg.engineFreq = engineFreq
    dbg.engineGain = engineGain
    dbg.waterGain = Math.max(0, waterGain)
    dbg.hissGain = hissGain
    dbg.boosting = boosting
    dbg.muted = this.muted
    dbg.contextState = this.ac ? this.ac.state : 'none'

    if (!this.ac || !this.engOsc1) return
    const now = this.ac.currentTime
    const smooth = 0.045

    this.engOsc1!.frequency.setTargetAtTime(engineFreq, now, smooth)
    this.engOsc2!.frequency.setTargetAtTime(engineFreq * 1.011, now, smooth)
    // 噴射時濾波器開更亮(+30% 亮度感)
    const cutoff = (380 + rpm * 1900) * (boosting ? 1.45 : 1)
    this.engFilter!.frequency.setTargetAtTime(cutoff, now, smooth)
    this.engGain!.gain.setTargetAtTime(engineGain, now, smooth)
    // 怠速噗噗:rpm 低時 LFO 深度大,高轉速時消失
    this.lfoDepth!.gain.setTargetAtTime(Math.max(0, 0.35 - rpm) * 0.18, now, 0.1)

    this.waterGain!.gain.setTargetAtTime(Math.max(0, waterGain), now, 0.08)
    this.hissGain!.gain.setTargetAtTime(hissGain, now, 0.05)
  }

  // ════════════════════════ 事件音(一次性節點,事件頻率低)════════════════════════

  /** 落水悶擊:低頻正弦下掃 + 噪聲爆點,強度隨 impact */
  private playLand(impact: number): void {
    if (!this.ac || !this.master) return
    const ac = this.ac
    const t = ac.currentTime

    // 低頻悶擊
    const osc = ac.createOscillator()
    osc.type = 'sine'
    osc.frequency.setValueAtTime(95, t)
    osc.frequency.exponentialRampToValueAtTime(38, t + 0.28)
    const g = ac.createGain()
    g.gain.setValueAtTime(0.5 * impact + 0.08, t)
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.32)
    osc.connect(g)
    g.connect(this.master)
    osc.start(t)
    osc.stop(t + 0.35)

    // 噪聲濺水爆點(重用常駐噪聲緩衝)
    const burst = ac.createBufferSource()
    burst.buffer = this.noiseBuffer
    const bf = ac.createBiquadFilter()
    bf.type = 'lowpass'
    bf.frequency.value = 1400
    const bg = ac.createGain()
    bg.gain.setValueAtTime(0.35 * impact, t)
    bg.gain.exponentialRampToValueAtTime(0.001, t + 0.22)
    burst.connect(bf)
    bf.connect(bg)
    bg.connect(this.master)
    burst.start(t)
    burst.stop(t + 0.25)
  }

  /** 起跑喇叭:3/2/1 三短(低),0 一長(高) */
  private playHorn(n: number): void {
    if (!this.ac || !this.master) return
    if (n === this.lastHornNum) return // 事件與輪詢重疊時去重
    this.lastHornNum = n
    const ac = this.ac
    const t = ac.currentTime
    const long = n <= 0
    const freq = long ? 880 : 440
    const dur = long ? 0.55 : 0.14

    const osc = ac.createOscillator()
    osc.type = 'square'
    osc.frequency.value = freq
    const f = ac.createBiquadFilter()
    f.type = 'lowpass'
    f.frequency.value = 2400
    const g = ac.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(long ? 0.22 : 0.16, t + 0.012)
    g.gain.setValueAtTime(long ? 0.22 : 0.16, t + dur - 0.03)
    g.gain.exponentialRampToValueAtTime(0.001, t + dur)
    osc.connect(f)
    f.connect(g)
    g.connect(this.master)
    osc.start(t)
    osc.stop(t + dur + 0.05)
  }

  /** 過門清脆琶音:兩音上行叮咚 */
  private playGateChime(): void {
    if (!this.ac || !this.master) return
    const notes = [1318.5, 1760] // E6 → A6
    for (let i = 0; i < notes.length; i++) this.ping(notes[i], i * 0.07, 0.09, 0.22)
  }

  /** 噴射 whoosh:噪聲過帶通,中心頻率上掃 */
  private playWhoosh(): void {
    if (!this.ac || !this.master) return
    const ac = this.ac
    const t = ac.currentTime
    const src = ac.createBufferSource()
    src.buffer = this.noiseBuffer
    const bp = ac.createBiquadFilter()
    bp.type = 'bandpass'
    bp.Q.value = 1.6
    bp.frequency.setValueAtTime(320, t)
    bp.frequency.exponentialRampToValueAtTime(3600, t + 0.45)
    const g = ac.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(0.34, t + 0.08)
    g.gain.exponentialRampToValueAtTime(0.001, t + 0.55)
    src.connect(bp)
    bp.connect(g)
    g.connect(this.master)
    src.start(t)
    src.stop(t + 0.6)
  }

  /** 完賽小旋律:明快的五聲音階上行琶音(合調色盤的陽光感) */
  private playFinishMelody(): void {
    if (!this.ac || !this.master) return
    // C 大調五聲音階:C5 D5 E5 G5 A5 C6
    const scale = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5]
    const seq = [0, 2, 3, 5, 4, 5]
    for (let i = 0; i < seq.length; i++) {
      const last = i === seq.length - 1
      this.ping(scale[seq[i]], i * 0.13, last ? 0.5 : 0.12, 0.2)
    }
  }

  /** 通用短音:三角波 + 快速起音、指數衰減 */
  private ping(freq: number, delay: number, dur: number, vol: number): void {
    if (!this.ac || !this.master) return
    const ac = this.ac
    const t = ac.currentTime + delay
    const osc = ac.createOscillator()
    osc.type = 'triangle'
    osc.frequency.value = freq
    const g = ac.createGain()
    g.gain.setValueAtTime(0.0001, t)
    g.gain.linearRampToValueAtTime(vol, t + 0.01)
    g.gain.exponentialRampToValueAtTime(0.001, t + dur)
    osc.connect(g)
    g.connect(this.master)
    osc.start(t)
    osc.stop(t + dur + 0.05)
  }
}
