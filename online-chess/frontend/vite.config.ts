import { defineConfig } from 'vite'
import react from '@vitejs/plugin-react'
import { TanStackRouterVite } from '@tanstack/router-plugin/vite'
import { fileURLToPath } from 'node:url'

const fromRoot = (relativePath: string) => fileURLToPath(new URL(relativePath, import.meta.url))
const gatewayA = process.env.API_TARGET ?? 'http://localhost:3000'
const gatewayB = process.env.API_TARGET_B ?? 'http://localhost:3001'

// VITE_PORT, API_TARGET and API_TARGET_B let several projects run side by side.
// REST goes to gateway A; the WebSocket goes to gateway A at /ws or gateway B at /ws-b,
// so two browsers can play one game through different gateways.
export default defineConfig({
  plugins: [TanStackRouterVite(), react()],
  resolve: {
    alias: { '@': fromRoot('./src') },
  },
  server: {
    allowedHosts: ['host.docker.internal'],
    port: Number(process.env.VITE_PORT ?? 5173),
    strictPort: true,
    proxy: {
      '/api': { target: gatewayA, changeOrigin: true },
      '/ws-b': { target: gatewayB, ws: true, changeOrigin: true },
      '/ws': { target: gatewayA, ws: true, changeOrigin: true },
    },
  },
})
