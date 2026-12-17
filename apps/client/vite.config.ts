import { createReadStream, existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * 대화 모드의 VAD 런타임(public/vad/, scripts/copy-vad-assets.mjs)을 dev 서버에서도 원본 그대로
 * 내려준다. onnxruntime-web 이 `ort-wasm-simd-threaded.mjs` 를 동적 import 하는데, Vite dev 서버는
 * public/ 의 .mjs 를 모듈로 요청받으면 "should not be imported from source code" 로 500 을 낸다
 * (운영 빌드는 정적 파일이라 상관없다). 그 경로만 Vite 의 변환 파이프라인 앞에서 가로챈다.
 */
function serveVadAssetsRaw(): Plugin {
  const dir = join(__dirname, 'public', 'vad');
  const types: Record<string, string> = {
    '.mjs': 'text/javascript',
    '.js': 'text/javascript',
    '.wasm': 'application/wasm',
    '.onnx': 'application/octet-stream',
  };
  return {
    name: 'awb-serve-vad-assets-raw',
    apply: 'serve',
    configureServer(server) {
      server.middlewares.use('/vad', (req, res, next) => {
        const name = normalize(decodeURIComponent((req.url || '/').split('?')[0])).replace(/^([/\\])+/, '');
        const file = join(dir, name);
        if (!file.startsWith(dir) || !existsSync(file) || !statSync(file).isFile()) return next();
        const ext = name.slice(name.lastIndexOf('.'));
        res.setHeader('Content-Type', types[ext] || 'application/octet-stream');
        createReadStream(file).pipe(res);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), serveVadAssetsRaw()],
  server: {
    port: 7700,
    // host 는 지정하지 않는다 — Vite 기본값(localhost)으로만 연다. 개발 서버는 요청을 받아 소스를
    // 변환·실행하는 서버라, 네트워크에 열면 그 서버의 버그가 곧 원격 공격면이 된다
    // (GHSA-p4f5-76q4-ffq7: `--host`/`server.host` 로 노출된 dev 서버의 원격 코드 실행).
    // `vite preview` 도 server.host 를 물려받는다. 다른 기기에서 열어야 할 때만
    // `npm run dev -w client -- --host <주소>` 로 그 실행에 한해 연다.
    proxy: {
      '/api': {
        target: 'http://localhost:7701',
        changeOrigin: true,
      },
      '/mcp': {
        target: 'http://localhost:7701',
        changeOrigin: true,
      },
    },
  },
});
