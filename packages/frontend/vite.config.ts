import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'

/** 前端只消费 @leader/shared 契约与后端 /api/*，构建产物由 serve.mjs 同源托管。 */
export default defineConfig({
  plugins: [react()],
  build: {
    outDir: 'dist',
    emptyOutDir: true,
    target: 'es2023',
    sourcemap: false,
  },
  server: {
    port: 3012,
    strictPort: false,
    proxy: {
      '/api': { target: 'http://127.0.0.1:3001', changeOrigin: false },
    },
  },
})
