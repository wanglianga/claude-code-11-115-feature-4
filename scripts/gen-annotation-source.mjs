/**
 * 生成本地注释源模拟器的两版数据（public/annotations/source-*.json）。
 * 运行：node scripts/gen-annotation-source.mjs
 * 复用 src/annotations/sample.ts 的确定性样例（10 注 × 100 字节）。
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildSampleWorld, SAMPLE_VERSION, SAMPLE_VERSION_B } from '../src/annotations/sample.ts';

const outDir = join(dirname(fileURLToPath(import.meta.url)), '..', 'public', 'annotations');
mkdirSync(outDir, { recursive: true });

for (const [name, version] of [
  ['source-a.json', SAMPLE_VERSION],
  ['source-b.json', SAMPLE_VERSION_B],
]) {
  const w = buildSampleWorld(version);
  const payload = {
    catalog: w.catalog,
    contents: w.catalog.entries.map((e) => ({
      sha256: e.sha256,
      text: w.contentBySha.get(e.sha256),
    })),
  };
  writeFileSync(join(outDir, name), JSON.stringify(payload, null, 2));
  console.log('written:', join(outDir, name), 'entries:', w.catalog.entries.length);
}
