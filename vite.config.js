import { defineConfig } from 'vite';
import fs from 'fs';
import path from 'path';

/**
 * Injects all emitted dist/ asset paths and a fresh cache version into dist/sw.js
 * so the PWA precaches every Vite-hashed bundle on install.
 */
function pwaPrecachePlugin() {
  return {
    name: 'fms-pwa-precache',
    apply: 'build',
    closeBundle() {
      const distDir = path.resolve(process.cwd(), 'dist');
      const swPath = path.join(distDir, 'sw.js');
      if (!fs.existsSync(swPath)) return;

      const files = [];
      function walk(dir) {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            walk(full);
          } else {
            const rel = '/' + path.relative(distDir, full).replace(/\\/g, '/');
            if (rel !== '/sw.js') {
              files.push(rel);
            }
          }
        }
      }
      walk(distDir);

      const assetList = Array.from(new Set(['/', ...files]));
      const versionTag = `'fms-offline-v${Date.now()}'`;
      let swContent = fs.readFileSync(swPath, 'utf8');

      swContent = swContent.replace(
        /\/\* __CACHE_NAME__ \*\/[\s\S]*?\/\* __CACHE_NAME_END__ \*\//,
        versionTag
      );
      swContent = swContent.replace(
        /\/\* __PRECACHE_START__ \*\/[\s\S]*?\/\* __PRECACHE_END__ \*\//,
        JSON.stringify(assetList, null, 2)
      );

      fs.writeFileSync(swPath, swContent, 'utf8');
      console.log(`[PWA] Injected ${assetList.length} assets into dist/sw.js`);
    }
  };
}

export default defineConfig({
  plugins: [pwaPrecachePlugin()],
  server: {
    port: 5173,
    host: true
  }
});
