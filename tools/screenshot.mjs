#!/usr/bin/env node
/**
 * INKWAVE GP 截圖驗證工具(Playwright,無頭)。
 * 用途:把遊戲決定性地推進到指定時刻、從多個機位擷取 retina 畫面。
 * 所有「畫面看起來如何」的宣稱,一律以本工具輸出的實際像素為準。
 *
 * 用法範例:
 *   node tools/screenshot.mjs --time 12 --cams chase,side,beauty --prefix water
 *   node tools/screenshot.mjs --time 0.5 --cams orbit --input '{"throttle":1}'
 *   node tools/screenshot.mjs --seq 2,6,10,14 --cams chase
 * 參數:
 *   --time N        推進到模擬時間 N 秒(預設 8)
 *   --seq a,b,c     多個時間點(覆蓋 --time)
 *   --cams a,b      機位:chase|front|side|top|beauty|orbit(預設 chase,beauty)
 *   --input JSON    模擬期間注入的輸入(如 '{"throttle":1,"steer":0.5}',預設全油門)
 *   --seed N        隨機種子(預設 7)
 *   --w/--h/--scale 視窗與縮放(預設 1440x900 @2x = retina)
 *   --prefix NAME   輸出檔名前綴(預設 shot)
 *   --out DIR       輸出目錄(預設 shots/)
 *   --state         同時輸出遊戲狀態 JSON
 */
import { chromium } from 'playwright'
import { spawn } from 'node:child_process'
import { mkdirSync } from 'node:fs'
import { resolve, join } from 'node:path'

const args = process.argv.slice(2)
function arg(name, def) {
  const i = args.indexOf(`--${name}`)
  if (i === -1) return def
  const v = args[i + 1]
  return v === undefined || v.startsWith('--') ? true : v
}

const W = Number(arg('w', 1440))
const H = Number(arg('h', 900))
const SCALE = Number(arg('scale', 2))
const SEED = Number(arg('seed', 7))
const PREFIX = String(arg('prefix', 'shot'))
const OUT = resolve(String(arg('out', 'shots')))
const CAMS = String(arg('cams', 'chase,beauty')).split(',').filter(Boolean)
const TIMES = arg('seq', null) ? String(arg('seq')).split(',').map(Number) : [Number(arg('time', 8))]
const INPUT = JSON.parse(String(arg('input', '{"throttle":1}')))
const WANT_STATE = arg('state', false) !== false
const URL_BASE = String(arg('url', 'http://localhost:5173'))

mkdirSync(OUT, { recursive: true })

/** 若開發伺服器沒開,自行啟動一個(結束時關閉) */
async function ensureServer() {
  try {
    const res = await fetch(URL_BASE, { signal: AbortSignal.timeout(1500) })
    if (res.ok) return null
  } catch {}
  console.log('[shot] 啟動 vite 開發伺服器…')
  const proc = spawn('npx', ['vite', '--port', '5173', '--strictPort'], {
    cwd: resolve(import.meta.dirname, '..'),
    stdio: 'ignore',
    detached: false,
    env: { ...process.env, PATH: `/opt/homebrew/bin:${process.env.PATH ?? ''}` },
  })
  for (let i = 0; i < 60; i++) {
    await new Promise((r) => setTimeout(r, 500))
    try {
      const res = await fetch(URL_BASE, { signal: AbortSignal.timeout(1500) })
      if (res.ok) return proc
    } catch {}
  }
  proc.kill()
  throw new Error('vite 伺服器啟動逾時')
}

const server = await ensureServer()
const browser = await chromium.launch({
  args: ['--use-angle=metal', '--enable-gpu', '--ignore-gpu-blocklist'],
})
const page = await browser.newPage({
  viewport: { width: W, height: H },
  deviceScaleFactor: SCALE,
})

const consoleErrors = []
page.on('console', (msg) => {
  if (msg.type() === 'error' || msg.type() === 'warning') consoleErrors.push(`[${msg.type()}] ${msg.text()}`)
})
page.on('pageerror', (err) => consoleErrors.push(`[pageerror] ${err.message}`))

await page.goto(`${URL_BASE}/?test=1&seed=${SEED}`, { waitUntil: 'domcontentloaded' })
await page.waitForFunction(() => window.__GAME_READY__ === true, { timeout: 20000 })

const files = []
for (const t of TIMES) {
  for (const cam of CAMS) {
    await page.evaluate(
      ({ t, cam, input }) => window.__GAME__.snap({ time: t, cam, input }),
      { t, cam, input: INPUT }
    )
    // 等一幀確保繪製完成
    await page.evaluate(() => new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))))
    const file = join(OUT, `${PREFIX}_t${String(t).replace('.', '_')}_${cam}.png`)
    await page.screenshot({ path: file })
    files.push(file)
    console.log(`[shot] ${file}`)
  }
}

if (WANT_STATE) {
  const state = await page.evaluate(() => window.__GAME__.state())
  console.log('[state]', JSON.stringify(state))
}

if (consoleErrors.length) {
  console.log('[console] 頁面錯誤/警告:')
  for (const e of consoleErrors.slice(0, 30)) console.log('  ' + e)
} else {
  console.log('[console] 無錯誤')
}

await browser.close()
if (server) server.kill()
console.log(`[shot] 完成,共 ${files.length} 張`)
