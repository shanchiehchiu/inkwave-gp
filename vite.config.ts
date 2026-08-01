import { defineConfig } from 'vite'

// INKWAVE GP 的 Vite 設定:單頁應用,不需要額外外掛。
// 開發伺服器固定埠號,讓 Playwright 截圖工具可以穩定連線。
export default defineConfig({
  server: { port: 5173, strictPort: true },
  preview: { port: 4173, strictPort: true },
  build: { target: 'es2022', sourcemap: false },
})
