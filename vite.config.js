import { createRequire } from 'node:module'
import { cpSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, URL } from 'node:url'
import { defineConfig, loadEnv } from 'vite'
import react from '@vitejs/plugin-react'
import express from 'express'
import { getConnectableHost, normalizeLoopbackHost } from './shared/networkHosts.js'

// The client shows the installed package version so it can be compared against the
// version the server process is actually running. Reading package.json here and
// injecting it keeps the frontend free of imports that reach outside src/.
const pkg = createRequire(import.meta.url)('./package.json')
const vditorAssets = fileURLToPath(new URL('./node_modules/vditor/dist/', import.meta.url))

export default defineConfig(({ mode }) => {
  // Load env file based on `mode` in the current working directory.
  const env = loadEnv(mode, process.cwd(), '')

  const configuredHost = env.HOST || '0.0.0.0'
  // if the host is not a loopback address, it should be used directly. 
  // This allows the vite server to EXPOSE all interfaces when the host 
  // is set to '0.0.0.0' or '::', while still using 'localhost' for browser 
  // URLs and proxy targets.
  const host = normalizeLoopbackHost(configuredHost)
  
  const proxyHost = getConnectableHost(configuredHost)
  // TODO: Remove support for legacy PORT variables in all locations in a future major release, leaving only SERVER_PORT.
  const serverPort = env.SERVER_PORT || process.env.SERVER_PORT || env.PORT || process.env.PORT || 3001

  return {
    plugins: [react(), {
      name: 'local-vditor-assets',
      configureServer(server) {
        server.middlewares.use('/vditor/dist', express.static(vditorAssets))
      },
      writeBundle(output) {
        // Vditor loads its engine, formulas and diagrams on demand, entirely from this server.
        cpSync(vditorAssets, path.resolve(output.dir || 'dist', 'vditor/dist'), { recursive: true })
      },
    }],
    define: {
      __APP_VERSION__: JSON.stringify(pkg.version)
    },
    resolve: {
      alias: {
        '@': fileURLToPath(new URL('./src', import.meta.url)),
        '@shared': fileURLToPath(new URL('./shared', import.meta.url))
      }
    },
    server: {
      host,
      port: parseInt(env.VITE_PORT) || 5173,
      proxy: {
        '/api': `http://${proxyHost}:${serverPort}`,
        '/mcp': `http://${proxyHost}:${serverPort}`,
        '/health': `http://${proxyHost}:${serverPort}`,
        '/ws': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/shell': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        },
        '/file-tree': {
          target: `ws://${proxyHost}:${serverPort}`,
          ws: true
        }
      }
    },
    worker: { format: 'es' },
    build: {
      target: 'esnext',
      outDir: 'dist',
      chunkSizeWarningLimit: 1000,
      rollupOptions: {
        input: fileURLToPath(new URL('./index.html', import.meta.url)),
        treeshake: {
          // Keep CSS assets (including `?inline`/`?url` queries) and i18n init side effects;
          // other `src/modules/**` TypeScript modules are kept side-effect-free so mobile bundles
          // cleanly tree-shake desktop-only workspace dependencies.
          moduleSideEffects(id) {
            const normalized = id.replace(/\\/g, '/')
            if (
              normalized.includes('/node_modules/')
              || /\.css(?:$|\?)/.test(normalized)
              || normalized.includes('/src/modules/i18n/')
            ) {
              return true
            }
            if (normalized.includes('/src/modules/') && /\.[cm]?tsx?$/.test(normalized)) {
              return false
            }
            return true
          }
        },
        output: {
          manualChunks(id) {
            const normalized = id.replace(/\\/g, '/')
            if (
              normalized.includes('/node_modules/react/')
              || normalized.includes('/node_modules/react-dom/')
              || normalized.includes('/node_modules/react-router/')
              || normalized.includes('/node_modules/react-router-dom/')
              || normalized.includes('/node_modules/scheduler/')
            ) {
              return 'vendor-react'
            }
            if (
              normalized.includes('/node_modules/@uiw/react-codemirror/')
              || normalized.includes('/node_modules/@codemirror/')
            ) {
              return 'vendor-codemirror'
            }
            if (normalized.includes('/node_modules/@xterm/')) {
              return 'vendor-xterm'
            }
          }
        }
      }
    }
  }
})
