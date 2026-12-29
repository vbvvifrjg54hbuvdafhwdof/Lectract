import { build } from 'esbuild';
import { readdirSync, rmSync, mkdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const testsDir = resolve(root, 'tests');
const outDir = '/tmp/lextract-node-tests';

rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });

const testFiles = readdirSync(testsDir)
  .filter((f) => f.endsWith('.test.ts'))
  .sort()
  .map((f) => join(testsDir, f));

if (testFiles.length === 0) {
  console.error('No test files found in tests/');
  process.exit(1);
}

const builtFiles = [];
for (const entry of testFiles) {
  const name = entry.split('/').pop().replace(/\.ts$/, '.mjs');
  const outfile = join(outDir, name);
  await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    sourcemap: false,
    logLevel: 'warning',
    external: ['node:*'],
  });
  builtFiles.push(outfile);
}

const result = spawnSync(process.execPath, ['--test', ...builtFiles], {
  stdio: 'inherit',
  cwd: root,
});

rmSync(outDir, { recursive: true, force: true });
process.exit(result.status ?? 1);
