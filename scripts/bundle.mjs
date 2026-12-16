// Bundles ssh2 (and its pure-JS dependencies) into the compiled node, so the
// published package has no runtime "dependencies" (n8n community node rule) and
// does not clash with the ssh2 version that n8n itself ships.
//
// ssh2's optional native addons (cpu-features, sshcrypto.node) stay external:
// ssh2 loads them inside try/catch and falls back to pure JS when missing.
import { build } from 'esbuild';
import { readdir, rm, stat } from 'node:fs/promises';
import { join } from 'node:path';

const entry = 'dist/nodes/SftpPlus/SftpPlus.node.js';

await build({
	entryPoints: [entry],
	outfile: entry,
	allowOverwrite: true,
	bundle: true,
	platform: 'node',
	target: 'node20',
	format: 'cjs',
	sourcemap: false,
	legalComments: 'inline',
	external: ['n8n-workflow', 'cpu-features', '*.node'],
	logLevel: 'warning',
});

// The bundled node no longer needs the per-file output of lib/ and descriptions/.
for (const dir of ['dist/nodes/SftpPlus/lib', 'dist/nodes/SftpPlus/descriptions']) {
	await rm(dir, { recursive: true, force: true });
}
// Drop stale source maps and typings that point at the removed files.
await rm(entry.replace(/\.js$/, '.d.ts'), { force: true });
await rm(`${entry}.map`, { force: true });
// Build cache, not needed in the published package.
await rm('dist/tsconfig.tsbuildinfo', { force: true });

const size = (await stat(entry)).size;
const files = await readdir(join('dist', 'nodes', 'SftpPlus'));
console.log(`Bundled ${entry} (${Math.round(size / 1024)} KB): ${files.join(', ')}`);
