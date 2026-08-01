# INKWAVE GP — 架構契約

賽璐璐卡通渲染的街機快艇競速。**本文件是所有子系統開發的共同契約;違反契約的程式碼不得合入。**

## 世界慣例

- 單位:公尺、秒。物理固定 60Hz 步長;表演層每畫面幀。
- 船首朝本地 **+Z**;heading θ → 前向 = `(sinθ, 0, cosθ)`。
- 模擬時間一律用 `ctx.simTime`(決定性),**禁用** `performance.now()` / `Date.now()` 於邏輯層。
- 隨機一律用 `ctx.rng`(可播種),**禁用** `Math.random()`。
- 顏色一律取自 `src/core/Palette.ts`,**禁止自行發明顏色**。
- 註解一律使用繁體中文。

## 單一事實來源

| 主題 | 檔案 | 說明 |
|---|---|---|
| 波形 | `src/core/WaveConfig.ts` | TS 取樣(物理/賽道)與 `oceanGLSL()`(著色器)同源產生。改波形只能改 `WAVES` 陣列。 |
| 賽道 | `src/core/Course.ts` | CatmullRom 封閉曲線、最近點查詢、門位、起跑格。 |
| 調色盤/太陽 | `src/core/Palette.ts` | 全遊戲顏色與固定太陽方向 `SUN_DIRECTION`。 |
| 卡通打光 | `src/rendering/ToonMaterial.ts` | 三帶階梯(0.74/0.42,half-Lambert 域)+ 帶狀高光 + 邊緣光 + 距離霧。 |
| 描邊 | `src/rendering/Outline.ts` | 反轉外殼、平滑法線、螢幕空間近似等寬。 |

## 子系統擁有權(各代理只能改自己目錄內的檔案)

| 目錄 | 擁有者 | 進入點 API(不得變更簽名) |
|---|---|---|
| `src/water/` | 水面代理 | `Ocean(ctx)` / `update(dt)` / `root` |
| `src/rendering/` | 渲染代理 | `Sky(ctx)`、`PostPipeline(ctx)` / `setSize(w,h,pr)` / `render(dt)`(ToonMaterial/Outline 可增強、不可破壞既有選項) |
| `src/boats/` | 物理代理 | `BoatManager(ctx)` / `fixedUpdate(dt)` / `visualUpdate(dt)` / `boatRoots`;每船根節點含 `riderAnchor` |
| `src/race/` | 賽事代理 | `RaceManager(ctx)` / `update(dt)`(於物理步前;寫入 AI 船輸入與賽事狀態) |
| `src/characters/` | 角色代理 | `RiderManager(ctx, boatRoots)` / `update(dt)` |
| `src/camera/`+`src/ui/`+`src/audio/` | HUD 代理 | `ChaseCamera(ctx)` / `setMode(m)` / `update(dt)`;`HUD(ctx)` / `update(dt)`;`AudioSystem(ctx)` / `update(dt)` / `setMuted(m)` |
| `src/core/`、`src/Game.ts`、`src/main.ts`、`tools/` | 整合者 | 不經整合者同意不得修改 |

跨系統溝通:讀寫 `ctx.boats`(`BoatState`,見 `src/core/types.ts` 的欄位擁有權註記)、`ctx.race`,事件走 `ctx.events`(`EventBus`)。

## 資料流(每幀)

```
input → RaceManager.update(AI 寫輸入、賽事狀態)
      → BoatManager.fixedUpdate ×N(60Hz 物理)
      → BoatManager.visualUpdate → RiderManager → Ocean → ChaseCamera → HUD → Audio
      → PostPipeline.render
```

## 美術方向鐵則

1. **零 PBR**。所有表面走 `makeToonMaterial` 或遵守同樣分帶語言的自訂 shader。
2. 硬邊分帶:所有漸層都要階梯化,過渡只允許 1~2 像素的 fwidth 抗鋸齒。
3. 墨線:反轉外殼(外部輪廓)+ Sobel 後製(內部線),兩者互補不重疊;墨色 `PALETTE.ink`,遠處隨霧淡出。
4. 遠景一律融入 `PALETTE.haze`(共享 `TOON_GLOBALS` uniform)。
5. 零外部資產:網格程序化、貼圖 canvas/shader 生成、音效 Web Audio 合成。

## 效能預算(M 系列 Mac、Chrome、retina)

- 60fps 鎖定;單幀 CPU+GPU < 16ms。draw call < 200。
- 重複物件(門、浮標、粒子)用 InstancedMesh。
- 幾何生成一次,更新走 uniform / instanceMatrix / 頂點屬性,避免每幀重建。
- 每幀零 GC 壓力:熱路徑不 new(模組層級暫存向量)。

## 驗證(每次修改後必跑)

```bash
npx tsc --noEmit                                  # 型別必須乾淨
node tools/screenshot.mjs --time 8 --cams chase,beauty,side --prefix <子系統名>
```

截圖工具會自動連既有 dev 伺服器(localhost:5173)。**所有視覺宣稱以截圖為準**;主控台必須零錯誤。`--input '{"throttle":1,"steer":0.6}'` 可注入駕駛輸入;`window.__GAME__.state()` 可讀遊戲狀態。
