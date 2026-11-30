// Bundles the app into dist/. Main, preload and pipeline run in Node; the renderer runs in the window.
import { build } from 'esbuild'
import { copyFileSync, mkdirSync } from 'node:fs'

const node = { bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true, logLevel: 'info' }
mkdirSync('dist', { recursive: true })
await Promise.all([
  build({ ...node, entryPoints: ['src/main.ts'], outfile: 'dist/main.cjs', external: ['electron', 'node-pty'] }),
  build({ ...node, entryPoints: ['src/preload.ts'], outfile: 'dist/preload.cjs', external: ['electron'] }),
  build({ ...node, entryPoints: ['src/pipeline.ts'], outfile: 'dist/pipeline.cjs' }),
  build({ bundle: true, platform: 'browser', format: 'iife', target: 'chrome130', sourcemap: true, logLevel: 'info',
    entryPoints: ['src/renderer/app.tsx'], outfile: 'dist/renderer.js', jsx: 'automatic',
    define: { 'process.env.NODE_ENV': '"production"' }, loader: { '.css': 'css' } }),
])
copyFileSync('src/renderer/index.html', 'dist/index.html')
