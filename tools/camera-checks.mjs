/**
 * 相機事件驅動效果的數值驗證。
 *
 * 為什麼要單獨一支:這四個效果(落水震動、漂移拉遠、倒數環繞、結算環繞)
 * 都是「在對的時機才出現」,截圖抓不到,讀程式碼也只能證明它寫了、不能證明它會動。
 * 這裡把相機從主迴圈拆出來單獨驅動 —— 凍結模擬、只呼叫 cameraRig.update(),
 * 這樣量到的位移就純粹來自相機自己的狀態機,沒有船在動造成的干擾。
 *
 * 用法:先 npm run dev,再 node tools/camera-checks.mjs
 */
import { chromium } from 'playwright'

const BASE = process.env.BASE_URL ?? 'http://localhost:5173/'
const results = []
const check = (name, ok, detail = '') => {
  results.push({ name, ok })
  console.log(`  ${ok ? '✓' : '✗'} ${name}${detail ? `  ${detail}` : ''}`)
}

const browser = await chromium.launch()
const page = await browser.newPage({ viewport: { width: 960, height: 600 } })
const pageErrors = []
page.on('pageerror', (e) => pageErrors.push(String(e)))
await page.goto(`${BASE}?test=1&seed=11`, { waitUntil: 'load' })
await page.waitForFunction(() => window.__GAME_READY__ === true)

const data = await page.evaluate(() => {
  const G = window.__GAME__
  const g = G.game
  const b = g.ctx.boats[0]
  const cam = g.ctx.camera
  const P = () => ({ x: cam.position.x, y: cam.position.y, z: cam.position.z })
  const D = (a, c) => Math.hypot(a.x - c.x, a.y - c.y, a.z - c.z)
  /** 相機相對船的水平方位角(0 = 正後方,π = 正前方)與距離 */
  const rel = () => {
    const q = b.quaternion
    const fx = 2 * (q.x * q.z + q.w * q.y)
    const fz = 1 - 2 * (q.x * q.x + q.y * q.y)
    const fl = Math.hypot(fx, fz) || 1
    const dx = cam.position.x - b.position.x
    const dz = cam.position.z - b.position.z
    const r = Math.hypot(dx, dz)
    // 與「船後方向」的夾角
    const cos = (-fx / fl) * (dx / (r || 1)) + (-fz / fl) * (dz / (r || 1))
    return { ang: Math.acos(Math.max(-1, Math.min(1, cos))), r, h: cam.position.y - b.position.y }
  }
  /** 相機是否高於該處海面(不變式:相機永不入水) */
  const aboveWater = () => cam.position.y - G.waterAt(cam.position.x, cam.position.z)
  let minClearance = Infinity
  const trackClearance = () => (minClearance = Math.min(minClearance, aboveWater()))

  // ── 1. 倒數電影感環繞:量「目標機位」的軌跡(update(10) 直接吸到目標)──
  const orbit = []
  for (const t of [0.05, 0.8, 1.6, 2.4, 2.95]) {
    g.advanceTo(t, { throttle: 0, brake: 0, steer: 0, drift: false })
    g.cameraRig.update(10)
    trackClearance()
    const r = rel()
    orbit.push({ t: +t.toFixed(2), countdown: +g.ctx.race.countdown.toFixed(2), ang: +((r.ang * 180) / Math.PI).toFixed(1), r: +r.r.toFixed(2), fov: +cam.fov.toFixed(1) })
  }

  // ── 2. race-start 甩鏡:綠燈時應發出事件並提高彈簧勁度 ──
  let raceStartFired = false
  g.ctx.events.on('race-start', () => (raceStartFired = true))
  g.advanceTo(3.4, { throttle: 1, brake: 0, steer: 0, drift: false })

  // 開起來,讓追逐機位穩定
  g.advanceTo(12, { throttle: 1, brake: 0, steer: 0, drift: false })
  for (let i = 0; i < 200; i++) {
    g.cameraRig.update(1 / 60)
    trackClearance()
  }
  const chase = rel()
  const settled = P()
  // 收斂確認:再更新一幀幾乎不動(之後量到的位移才能歸因給事件)
  g.cameraRig.update(1 / 60)
  const residual = D(P(), settled)

  // ── 3. 落水震動:發 land 事件,量相機偏離量與衰減 ──
  g.ctx.events.emit('land', { boat: 0, impact: 1 })
  const shake = []
  for (let i = 0; i < 60; i++) {
    g.cameraRig.update(1 / 60)
    trackClearance()
    shake.push(+D(P(), settled).toFixed(4))
  }
  const shakePeak = Math.max(...shake)
  const shakeTail = shake[shake.length - 1]
  // 非玩家船落水不該震(事件有帶船號)
  for (let i = 0; i < 90; i++) g.cameraRig.update(1 / 60) // 先讓震動歸零
  const quiet = P()
  g.ctx.events.emit('land', { boat: 2, impact: 1 })
  let otherBoatShake = 0
  for (let i = 0; i < 20; i++) {
    g.cameraRig.update(1 / 60)
    otherBoatShake = Math.max(otherBoatShake, D(P(), quiet))
  }

  // ── 4. 漂移拉遠:凍結模擬,只切 drifting 旗標比較機位 ──
  b.drifting = false
  for (let i = 0; i < 200; i++) g.cameraRig.update(1 / 60)
  const noDrift = rel()
  b.drifting = true
  b.steer = 1
  for (let i = 0; i < 200; i++) {
    g.cameraRig.update(1 / 60)
    trackClearance()
  }
  const drifting = rel()
  b.drifting = false
  b.steer = 0

  // ── 5. 噴射時 FOV 推寬 ──
  for (let i = 0; i < 120; i++) g.cameraRig.update(1 / 60)
  const fovNormal = cam.fov
  b.boostTimer = 1
  for (let i = 0; i < 120; i++) g.cameraRig.update(1 / 60)
  const fovBoost = cam.fov
  b.boostTimer = 0

  // ── 6. 結算環繞:切到 finished,量方位角是否持續繞行 ──
  g.ctx.race.phase = 'finished'
  const spin = []
  for (let k = 0; k < 6; k++) {
    g.advanceTo(g.ctx.simTime + 1.2, { throttle: 0, brake: 0, steer: 0, drift: false })
    g.cameraRig.update(10)
    trackClearance()
    const r = rel()
    spin.push({ ang: +((r.ang * 180) / Math.PI).toFixed(1), r: +r.r.toFixed(2), h: +r.h.toFixed(2) })
  }

  return {
    orbit,
    raceStartFired,
    chase: { ang: +((chase.ang * 180) / Math.PI).toFixed(1), r: +chase.r.toFixed(2), h: +chase.h.toFixed(2) },
    residual: +residual.toFixed(4),
    shakePeak: +shakePeak.toFixed(4),
    shakeTail: +shakeTail.toFixed(4),
    shakeMonotone: shake.slice(20).every((v, i, a) => i === 0 || v <= a[i - 1] + 1e-6),
    otherBoatShake: +otherBoatShake.toFixed(4),
    noDriftR: +noDrift.r.toFixed(2),
    driftingR: +drifting.r.toFixed(2),
    fovNormal: +fovNormal.toFixed(2),
    fovBoost: +fovBoost.toFixed(2),
    spin,
    minClearance: +minClearance.toFixed(3),
  }
})

console.log('\n相機事件驅動效果驗證(seed=11)\n')

// 1 倒數環繞
const angs = data.orbit.map((o) => o.ang)
const radii = data.orbit.map((o) => o.r)
console.table(data.orbit)
check('倒數運鏡從船頭側繞到船後(方位角遞減)', angs[0] > 120 && angs[angs.length - 1] < 20 && angs.every((a, i, x) => i === 0 || a <= x[i - 1] + 1), angs.join('° → ') + '°')
check('倒數運鏡同時把鏡頭往後拉開(半徑遞增)', radii[radii.length - 1] > radii[0] + 1.5, radii.join(' → '))
check('倒數特寫用較窄 FOV,綠燈時回到標準', data.orbit[0].fov < 55 && data.orbit[data.orbit.length - 1].fov > 56, `${data.orbit[0].fov} → ${data.orbit[data.orbit.length - 1].fov}`)

// 2 起跑
check('綠燈發出 race-start 事件(甩鏡觸發源)', data.raceStartFired)
check('賽中回到追逐機位(船後方、約 9~12m)', data.chase.ang < 25 && data.chase.r > 7 && data.chase.r < 14, JSON.stringify(data.chase))
check('量測前相機已收斂(殘留位移 < 1mm)', data.residual < 0.001, `${data.residual}m`)

// 3 落水震動
check('land 事件確實震到相機', data.shakePeak > 0.03, `峰值偏移 ${data.shakePeak}m`)
check('震動幅度收斂(不是暈鏡)', data.shakePeak < 0.35, `峰值 ${data.shakePeak}m`)
check('震動指數衰減至幾乎歸零', data.shakeTail < data.shakePeak * 0.05, `1 秒後剩 ${data.shakeTail}m`)
check('衰減單調(沒有反覆彈跳)', data.shakeMonotone)
check('別艘船落水不會震到玩家鏡頭', data.otherBoatShake < 0.002, `${data.otherBoatShake}m`)

// 4 漂移
check('漂移時鏡頭往後拉開', data.driftingR > data.noDriftR + 0.8, `${data.noDriftR}m → ${data.driftingR}m`)

// 5 噴射 FOV
check('噴射時 FOV 推寬(速度感)', data.fovBoost > data.fovNormal + 2, `${data.fovNormal}° → ${data.fovBoost}°`)

// 6 結算環繞
console.table(data.spin)
const spinAngs = data.spin.map((s) => s.ang)
check('結算階段鏡頭持續環繞(方位角一直在變)', new Set(spinAngs).size === spinAngs.length && Math.max(...spinAngs) - Math.min(...spinAngs) > 30, spinAngs.join('° / ') + '°')
check('結算機位比追逐更遠更高', data.spin[0].r > data.chase.r + 1.5 && data.spin[0].h > data.chase.h, `r=${data.spin[0].r} h=${data.spin[0].h}`)

// 不變式
check('全程相機從未低於海面(最小離水高)', data.minClearance > 0.5, `${data.minClearance}m`)

console.log('\n未捕捉的頁面錯誤:', pageErrors.length ? pageErrors : '無')
const failed = results.filter((r) => !r.ok)
console.log(`\n總計 ${results.length} 項,通過 ${results.length - failed.length},失敗 ${failed.length}`)
if (failed.length) console.log('失敗項目:', failed.map((f) => f.name).join(' / '))

await browser.close()
process.exit(failed.length === 0 && pageErrors.length === 0 ? 0 : 1)
