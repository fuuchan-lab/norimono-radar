import { defineConfig } from 'vite';

// GitHub Pages の独自ドメイン（https://norimono-radar.doitmyself.net/）のルートで配信する
// 版番号はビルドした日時（日本時間）。版番号・クレジットの表示と、新しい版への切り替えは public/appver.js
const appVersion = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 16).replace(/-/g, '.').replace('T', '.').replace(':', '')
const appver = {
  name: 'appver',
  transformIndexHtml: () => [
    { tag: 'script', attrs: { src: './appver.js', 'data-version': appVersion, defer: true }, injectTo: 'head' as const },
  ],
}

export default defineConfig({
  base: '/',
  plugins: [
    appver,],
  build: {
    // MapLibre 本体が約1MBあるため
    chunkSizeWarningLimit: 1500,
    rollupOptions: {
      output: {
        // MapLibre は別のファイルにする。アプリを更新しても、利用者のブラウザに残った MapLibre をそのまま使える
        manualChunks: (id: string) => (id.includes('node_modules/maplibre-gl/') ? 'maplibre' : undefined),
      },
    },
  },
});
