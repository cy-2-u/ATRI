import { build } from 'esbuild';
import { mkdirSync } from 'node:fs';

mkdirSync('dist', { recursive: true });

// 只打主入口与 restore（restore 可被外部脚本 import 单测）。
// shared/ 与 public/ 在运行时按项目根目录读取（Dockerfile 原样 COPY）。
const entries = [
  ['src/index.ts', 'dist/index.js'],
  ['scripts/restore.ts', 'dist/restore.js'],
];

for (const [entry, outfile] of entries) {
  await build({
    entryPoints: [entry],
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'esm',
    outfile,
    external: ['node:*'],
    sourcemap: false,
    logLevel: 'warning',
    // fastify/avvio 在 CJS 内动态 require('node:events')：ESM bundle 必须注入 createRequire
    banner: {
      js: "import { createRequire } from 'node:module';\nconst require = createRequire(import.meta.url);",
    },
  });
}
console.log('build ok');
