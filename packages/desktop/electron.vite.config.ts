import { defineConfig, externalizeDepsPlugin } from 'electron-vite';
import react from '@vitejs/plugin-react';
import { resolve } from 'node:path';
import { cpSync, mkdirSync } from 'node:fs';

const copyNativeIcon = {
  name: 'copy-helix-native-icon',
  closeBundle() {
    const out = resolve(__dirname, 'out/assets');
    mkdirSync(out, { recursive: true });
    for (const name of ['helix-mark.png', 'helix-drive.ico']) {
      cpSync(resolve(__dirname, 'src/renderer/assets', name), resolve(out, name));
    }
  },
};

export default defineConfig({
  main: {
    // The workspace packages are TypeScript compiled to dist; bundling them into
    // the main process keeps the installed app independent of node_modules
    // layout inside the npm workspace.
    plugins: [externalizeDepsPlugin({ exclude: ['@helix/core', '@helix/webdav'] }), copyNativeIcon],
    build: {
      // The workspace packages compile to CommonJS outside node_modules, which
      // Vite's default commonjsOptions would leave untouched.
      commonjsOptions: { include: [/node_modules/, /packages[\\/](core|webdav)[\\/]dist[\\/]/] },
      rollupOptions: {
        input: { index: resolve(__dirname, 'src/main/index.ts') },
        // `ws` treats these peer dependencies as optional and falls back to its
        // built-in JavaScript implementations when they are absent. Keeping
        // them external lets that guarded require fail inside `ws`'s try/catch
        // instead of turning the missing optional package into a startup crash.
        external: ['bufferutil', 'utf-8-validate'],
      },
    },
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/preload/index.ts') } } },
  },
  renderer: {
    root: resolve(__dirname, 'src/renderer'),
    publicDir: resolve(__dirname, 'src/renderer/assets'),
    build: { rollupOptions: { input: { index: resolve(__dirname, 'src/renderer/index.html') } } },
    plugins: [react()],
  },
});
