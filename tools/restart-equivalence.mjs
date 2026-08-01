// 重來一場的等價性驗證:restart() 後的狀態必須與「同種子全新開機」逐欄位相同。
// 這是 Game.restart() 的核心不變式 —— 任何漏重置的欄位都會在這裡現形。
import { chromium } from 'playwright'

const URL = 'http://localhost:5173/?test=1&seed=7'

/** 深度指紋:船況全欄位 + 相機 + 賽事 + rng 內部狀態 */
const FINGERPRINT = () => {
  const g = window.__GAME__.game
  const r = (x) => +x.toFixed(6)
  return {
    simTime: r(g.ctx.simTime),
    rngState: g.ctx.rng.s, // private 只是編譯期,執行期讀得到
    race: { ...g.ctx.race, countdown: r(g.ctx.race.countdown), raceTime: r(g.ctx.race.raceTime) },
    cam: {
      p: [r(g.ctx.camera.position.x), r(g.ctx.camera.position.y), r(g.ctx.camera.position.z)],
      q: [r(g.ctx.camera.quaternion.x), r(g.ctx.camera.quaternion.y), r(g.ctx.camera.quaternion.z), r(g.ctx.camera.quaternion.w)],
      fov: r(g.ctx.camera.fov),
    },
    boats: g.ctx.boats.map((b) => ({
      i: b.index,
      p: [r(b.position.x), r(b.position.y), r(b.position.z)],
      q: [r(b.quaternion.x), r(b.quaternion.y), r(b.quaternion.z), r(b.quaternion.w)],
      v: [r(b.velocity.x), r(b.velocity.y), r(b.velocity.z)],
      speed: r(b.speed),
      throttle: r(b.throttle),
      brake: r(b.brake),
      steer: r(b.steer),
      drift: b.drift,
      drifting: b.drifting,
      driftCharge: r(b.driftCharge),
      boostTimer: r(b.boostTimer),
      airborne: b.airborne,
      airTime: r(b.airTime),
      slipSpeed: r(b.slipSpeed),
      lap: b.lap,
      nextGate: b.nextGate,
      totalProgress: r(b.totalProgress),
      racePosition: b.racePosition,
      wrongWay: b.wrongWay,
      finished: b.finished,
      finishTime: r(b.finishTime),
      lapTimes: b.lapTimes.map(r),
    })),
  }
}

const RUN_INPUT = { throttle: 1, steer: 0.35, drift: true }

const browser = await chromium.launch()
const errors = []

async function open() {
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } })
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.goto(URL, { waitUntil: 'load' })
  await page.waitForFunction(() => window.__GAME_READY__ === true)
  return page
}

// ── A:全新開機 → 快進到 8 秒 ──
const a = await open()
await a.evaluate((inp) => window.__GAME__.snap({ time: 8, input: inp }), RUN_INPUT)
const fresh = await a.evaluate(FINGERPRINT)

// ── B:先跑一場很不一樣的(12 秒、反向轉、含完賽後狀態)→ restart → 同樣快進到 8 秒 ──
const b = await open()
await b.evaluate(() => window.__GAME__.snap({ time: 12, input: { throttle: 1, steer: -0.8, drift: true } }))
const dirty = await b.evaluate(FINGERPRINT)
await b.evaluate(() => window.__GAME__.game.restart())
const afterRestart = await b.evaluate(FINGERPRINT)
await b.evaluate((inp) => window.__GAME__.snap({ time: 8, input: inp }), RUN_INPUT)
const restarted = await b.evaluate(FINGERPRINT)

// ── C:全新開機但不快進(對照 restart 當下的乾淨狀態)──
const c = await open()
const boot = await c.evaluate(FINGERPRINT)

function diff(x, y, path = '', out = []) {
  if (JSON.stringify(x) === JSON.stringify(y)) return out
  if (x && y && typeof x === 'object' && typeof y === 'object') {
    for (const k of new Set([...Object.keys(x), ...Object.keys(y)])) diff(x[k], y[k], path ? `${path}.${k}` : k, out)
    return out
  }
  out.push(`${path}: fresh=${JSON.stringify(x)} restart=${JSON.stringify(y)}`)
  return out
}

const d1 = diff(boot, afterRestart)
const d2 = diff(fresh, restarted)
const changed = JSON.stringify(dirty) !== JSON.stringify(fresh)

console.log('── 前置檢查:髒狀態確實與目標狀態不同 →', changed ? 'OK' : '失敗(測試無意義)')
console.log('\n── 檢查 1:restart() 當下 vs 全新開機當下')
console.log(d1.length === 0 ? '  完全一致 ✓' : d1.map((s) => '  ✗ ' + s).join('\n'))
console.log('\n── 檢查 2:restart 後快進 8s vs 全新開機快進 8s')
console.log(d2.length === 0 ? '  完全一致 ✓' : d2.map((s) => '  ✗ ' + s).join('\n'))
console.log('\npageerrors:', errors.length ? errors : '無')
console.log('\n樣本(全新開機 8s 的玩家船):', JSON.stringify(fresh.boats[0].p), 'phase =', fresh.race.phase)

await browser.close()
process.exit(d1.length === 0 && d2.length === 0 && changed && errors.length === 0 ? 0 : 1)
