import { build } from 'esbuild'
import { readFile, rm, writeFile } from 'node:fs/promises'

await build({
  entryPoints: ['src/host/index.ts'],
  outfile: 'lib/host/index.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: false,
})

const clientBody = 'lib/client.body.js'
await build({
  entryPoints: ['src/client/index.tsx'],
  outfile: clientBody,
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  packages: 'external',
  jsx: 'automatic',
  loader: { '.css': 'text' },
  sourcemap: false,
})

const body = await readFile(clientBody, 'utf8')
const client = [
  'window.__ModuleLoader__.load({',
  '  id: "dsh-model-detect",',
  '  factory: (require) => {',
  '    var module = { exports: {} };',
  '    var exports = module.exports;',
  body,
  '    return module.exports;',
  '  },',
  '});',
  '',
].join('\n')
await writeFile('lib/client.js', client)
await rm(clientBody)
