/**
 * INKWAVE GP — 互動端對端測試。
 *
 * 為什麼要有這支:先前的驗證全是「快進 + 截圖」,只能證明畫面畫得出來,
 * 證明不了「按下去會發生什麼」—— R 鍵曾經整個沒接上,截圖測試完全沒抓到。
 * 這裡分成兩段,刻意用不同手段補不同的洞:
 *
 *   A. 真實鍵盤 / 真實 RAF —— 用 Playwright 送真的 keydown/keyup,遊戲跑真的主迴圈。
 *      涵蓋:倒數鎖油門、起跑、油門、過門、漂移蓄能→放開噴射、逆向偵測、M 靜音、R 重來。
 *   B. 決定性自動駕駛 / 測試模式 —— 在頁面內用賽道中心線算轉向,固定步長快進跑完三圈。
 *      涵蓋:圈數計算、完賽結算、結算面板、從結算畫面重來。
 *      (這段照真實時間跑要三、四分鐘,而且靠人按鍵不穩定,所以走決定性路徑。)
 *
 * 用法:先 npm run dev,再 node tools/e2e.mjs
 */
import { chromium } from 'playwright'

const BASE = process.env.BASE_URL ?? 'http://localhost:5173/'
const results = []

function check(name, ok, detail = '') {
  results.push({ name, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`)
}

/**
 * 頁面內用的 HUD 查詢輔助(以字串注入,因為 evaluate 的函式不能捕捉外部變數)。
 * HUD 元素沒有 id,只能用文字找;而 textContent 會往下含子孫,
 * 所以必須挑「最內層」那個 —— 否則抓到整個 HUD 根節點,顯示狀態全錯。
 * 可見性一律用 getClientRects():祖先被 display:none 也算不可見。
 */
const HUD_HELPERS = `
  const _all = (text) => [...document.querySelectorAll('div')].filter((d) => (d.textContent || '').includes(text))
  const deepest = (text) => { const a = _all(text); return a.filter((d) => !a.some((o) => o !== d && d.contains(o))).pop() || null }
  const visible = (text) => { const e = deepest(text); return !!e && e.getClientRects().length > 0 }
`

/** 玩家船 + 賽事 + HUD 的即時快照 */
const SNAP = `(() => {
  ${HUD_HELPERS}
  const g = window.__GAME__.game
  const b = g.ctx.boats[0]
  const r = (v) => +v.toFixed(2)
  return {
    simTime: r(g.ctx.simTime), phase: g.ctx.race.phase, countdown: r(g.ctx.race.countdown),
    speed: r(b.speed), x: r(b.position.x), z: r(b.position.z),
    drifting: b.drifting, driftCharge: +b.driftCharge.toFixed(3), boostTimer: +b.boostTimer.toFixed(3),
    wrongWay: b.wrongWay, nextGate: b.nextGate, lap: b.lap, lapTimes: b.lapTimes.length,
    muted: g.audio.isMuted(),
    wrongVisible: visible('WRONG WAY!'), resultsVisible: visible('FINISH!'),
    notReloaded: window.__NOT_RELOADED__ === true,
  }
})()`

const browser = await chromium.launch()
const pageErrors = []

// ══════════════════════════════════════════════════════════════
// A. 真實鍵盤 + 真實主迴圈
// ══════════════════════════════════════════════════════════════
console.log('\nA. 真實鍵盤互動(真實 RAF 主迴圈)')

const page = await browser.newPage({ viewport: { width: 960, height: 600 } })
page.on('pageerror', (e) => pageErrors.push('A: ' + e))
await page.goto(`${BASE}?seed=7`, { waitUntil: 'load' })
await page.waitForFunction(() => window.__GAME_READY__ === true)
// 這面旗子活得過 restart、活不過整頁重載 —— 用來證明 R 是就地重置
await page.evaluate(() => {
  window.__NOT_RELOADED__ = true
})
const snap = () => page.evaluate(SNAP)
const waitFor = (fn, timeout = 15000) => page.waitForFunction(fn, null, { timeout, polling: 100 })

// ── A1 倒數期間油門必須被鎖住 ──
// 判準用「位移」而非「速度為零」:船本來就會隨浪起伏晃出零點幾 m/s,
// 真正要證明的是它沒有偷跑出發車格。
await page.keyboard.down('ArrowUp')
const gridPos = await snap()
await page.waitForTimeout(1500)
const during = await snap()
const drifted = Math.hypot(during.x - gridPos.x, during.z - gridPos.z)
check('倒數期間按油門不會偷跑', during.phase === 'countdown' && drifted < 2, `位移=${drifted.toFixed(2)}m speed=${during.speed}`)

// ── A2 倒數結束自動起跑 ──
await waitFor(() => window.__GAME__.game.ctx.race.phase === 'racing')
check('倒數結束自動進入 racing', true)

// ── A3 油門推進 + 過門計數 ──
await page.waitForTimeout(3000)
const driving = await snap()
check('按住 ↑ 船會加速前進', driving.speed > 8, `speed=${driving.speed}`)
check('通過檢查門會累計(nextGate 前進)', driving.nextGate >= 1, `nextGate=${driving.nextGate}`)

// ── A4 漂移蓄能 → 放開噴射 ──
await page.keyboard.down('ArrowLeft')
await page.keyboard.down('Shift')
let charged = true
try {
  await waitFor(() => window.__GAME__.game.ctx.boats[0].driftCharge > 0.2, 8000)
} catch {
  charged = false
}
const atCharge = await snap()
check('按住漂移鍵轉向會蓄能', charged && atCharge.drifting, `drifting=${atCharge.drifting} charge=${atCharge.driftCharge}`)
await page.keyboard.up('Shift')
let boosted = true
try {
  await waitFor(() => window.__GAME__.game.ctx.boats[0].boostTimer > 0, 3000)
} catch {
  boosted = false
}
check('放開漂移鍵觸發噴射', boosted, `boostTimer=${(await snap()).boostTimer}`)
await page.keyboard.up('ArrowLeft')

// ── A5 逆向偵測(硬轉掉頭)──
await page.keyboard.down('ArrowRight')
let wrong = true
try {
  await waitFor(() => window.__GAME__.game.ctx.boats[0].wrongWay === true, 20000)
} catch {
  wrong = false
}
const atWrong = await snap()
check('掉頭逆行會被偵測', wrong, `wrongWay=${atWrong.wrongWay}`)
check('逆行時 HUD 顯示 WRONG WAY', atWrong.wrongVisible)
await page.keyboard.up('ArrowRight')

// ── A6 M 靜音切換 ──
const beforeMute = (await snap()).muted
await page.keyboard.press('m')
await waitFor((m) => window.__GAME__.game.audio.isMuted() !== m, 2000).catch(() => {})
const afterMute = (await snap()).muted
await page.keyboard.press('m')
await page.waitForTimeout(150)
const backMute = (await snap()).muted
check('M 切換靜音(且可切回)', afterMute !== beforeMute && backMute === beforeMute, `${beforeMute}→${afterMute}→${backMute}`)

// ── A7 R 就地重來 ──
await page.keyboard.up('ArrowUp')
const beforeRestart = await snap()
await page.keyboard.press('r')
let restarted = true
try {
  await waitFor(() => window.__GAME__.game.ctx.race.phase === 'countdown' && window.__GAME__.game.ctx.simTime < 1.5, 3000)
} catch {
  restarted = false
}
const afterRestart = await snap()
check('R 回到倒數階段', restarted && afterRestart.phase === 'countdown', `phase=${afterRestart.phase} simTime=${afterRestart.simTime}`)
check('R 是就地重置,沒有重載頁面', afterRestart.notReloaded)
check(
  'R 後船回到起跑格且靜止',
  Math.abs(afterRestart.speed) < 1 && afterRestart.nextGate === 0 && afterRestart.lap === 1 && Math.hypot(afterRestart.x - gridPos.x, afterRestart.z - gridPos.z) < 2,
  `speed=${afterRestart.speed} gate=${afterRestart.nextGate} lap=${afterRestart.lap}`,
)
check('R 後逆向警告已收起', !afterRestart.wrongVisible)
check('R 前後確實是兩場不同的比賽', beforeRestart.simTime > afterRestart.simTime + 5, `${beforeRestart.simTime}s → ${afterRestart.simTime}s`)

// 重來後仍然能正常玩(倒數會再跑一次、還能起跑)
await page.keyboard.down('ArrowUp')
let replayable = true
try {
  await waitFor(() => window.__GAME__.game.ctx.race.phase === 'racing' && window.__GAME__.game.ctx.boats[0].speed > 5, 12000)
} catch {
  replayable = false
}
check('重來後第二場可正常起跑行駛', replayable)
await page.keyboard.up('ArrowUp')
await page.close()

// ══════════════════════════════════════════════════════════════
// B. 決定性自動駕駛跑完整場
// ══════════════════════════════════════════════════════════════
console.log('\nB. 完整賽事流程(決定性自動駕駛)')

const p2 = await browser.newPage({ viewport: { width: 960, height: 600 } })
p2.on('pageerror', (e) => pageErrors.push('B: ' + e))
await p2.goto(`${BASE}?test=1&seed=3`, { waitUntil: 'load' })
await p2.waitForFunction(() => window.__GAME_READY__ === true)

const race = await p2.evaluate(`(() => {
  ${HUD_HELPERS}
  const G = window.__GAME__
  const g = G.game
  const b = g.ctx.boats[0]
  const events = []
  g.ctx.events.on('lap-complete', (p) => { if (p.boat === 0) events.push('lap' + p.lap) })
  g.ctx.events.on('race-finish', () => events.push('race-finish'))

  let guard = 0
  while (g.ctx.race.phase !== 'finished' && guard < 3000) {
    // 船首朝向:四元數作用在 +Z 上的水平投影
    const q = b.quaternion
    const head = Math.atan2(2 * (q.x * q.z + q.w * q.y), 1 - 2 * (q.x * q.x + q.y * q.y))
    const tgt = G.courseAhead(b.position.x, b.position.z, 0.03)
    let err = Math.atan2(tgt.x - b.position.x, tgt.z - b.position.z) - head
    err = ((err + Math.PI * 3) % (Math.PI * 2)) - Math.PI
    // 注意符號:steer 為正 = 右轉 = 航向角遞減(BoatPhysics 的 heading -= turnRate)
    const steer = Math.max(-1, Math.min(1, -err * 2.2))
    // 10Hz 控制迴圈;內部仍是 60Hz 固定步長
    g.advanceTo(g.ctx.simTime + 0.1, { throttle: 1, brake: 0, steer, drift: Math.abs(err) > 0.35 })
    guard++
  }
  g.renderOnce()
  return {
    phase: g.ctx.race.phase, simTime: +g.ctx.simTime.toFixed(2),
    lap: b.lap, lapTimes: b.lapTimes.map((t) => +t.toFixed(2)),
    finished: b.finished, position: b.racePosition,
    allFinished: g.ctx.boats.every((x) => x.finished),
    positions: g.ctx.boats.map((x) => x.racePosition).sort((a, c) => a - c),
    events, resultsVisible: visible('FINISH!'), guard,
  }
})()`)

check('三圈跑完進入 finished', race.phase === 'finished', `simTime=${race.simTime}s 名次=${race.position}`)
check('玩家記錄到三個單圈時間', race.lapTimes.length === 3, JSON.stringify(race.lapTimes))
check('單圈時間合理(每圈 > 10 秒)', race.lapTimes.length === 3 && race.lapTimes.every((t) => t > 10), JSON.stringify(race.lapTimes))
check('四艘船全部完賽', race.allFinished)
check('名次為 1..4 不重複', JSON.stringify(race.positions) === '[1,2,3,4]', JSON.stringify(race.positions))
check('lap-complete / race-finish 事件都有發出', race.events.filter((e) => e.startsWith('lap')).length >= 2 && race.events.includes('race-finish'), race.events.join(', '))
check('結算面板顯示出來', race.resultsVisible)

// ── 從結算畫面重來:HUD.reset() 必須把動態產生的結算卡片清乾淨 ──
const afterFinishRestart = await p2.evaluate(`(() => {
  ${HUD_HELPERS}
  const g = window.__GAME__.game
  g.restart()
  g.renderOnce()
  return {
    phase: g.ctx.race.phase, simTime: g.ctx.simTime, lap: g.ctx.boats[0].lap,
    finished: g.ctx.boats.some((b) => b.finished), lapTimes: g.ctx.boats[0].lapTimes.length,
    resultsStillInDom: document.body.textContent.includes('FINISH!'),
  }
})()`)
check('從結算畫面重來會回到倒數', afterFinishRestart.phase === 'countdown' && afterFinishRestart.simTime === 0, `phase=${afterFinishRestart.phase}`)
check('重來後完賽/圈數紀錄已清空', !afterFinishRestart.finished && afterFinishRestart.lap === 1 && afterFinishRestart.lapTimes === 0)
check('重來後結算卡片不再殘留於 DOM', !afterFinishRestart.resultsStillInDom)

await p2.close()
await browser.close()

// ══════════════════════════════════════════════════════════════
console.log('\n未捕捉的頁面錯誤:', pageErrors.length ? pageErrors : '無')
const failed = results.filter((r) => !r.ok)
console.log(`\n總計 ${results.length} 項,通過 ${results.length - failed.length},失敗 ${failed.length}`)
if (failed.length) console.log('失敗項目:', failed.map((f) => f.name).join(' / '))
process.exit(failed.length === 0 && pageErrors.length === 0 ? 0 : 1)
