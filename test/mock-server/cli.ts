/**
 * Run the mock SFTP server standalone (manual tests, docker-compose).
 *
 *   npm run mock-server
 *   MOCK_DELETE_ON_OPEN=1 MOCK_FSTAT_UNSUPPORTED=1 npm run mock-server
 *
 * Environment:
 *   MOCK_PORT (2222), MOCK_HOST (0.0.0.0), MOCK_USER (test), MOCK_PASSWORD (test)
 *   MOCK_HOST_KEY_FILE      persistent host key (generated if missing)
 *   MOCK_DELETE_ON_OPEN, MOCK_DELETE_ON_CLOSE, MOCK_DELETE_ON_EOF,
 *   MOCK_FSTAT_UNSUPPORTED, MOCK_STAT_UNSUPPORTED, MOCK_CLOSE_FAILS   (1/true)
 *   MOCK_SHORT_READS (bytes per READ), MOCK_DROP_AFTER_BYTES (bytes)
 *   MOCK_VERBOSE (1 = log every request)
 *
 * Sample files are created in /outbox. With a delete-on-download behaviour they
 * are re-created every MOCK_REFILL_SECONDS (default 30) so you can retry.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { utils } from 'ssh2';

import { startMockServer } from './server';
import type { MockBehaviour, RunningMockServer } from './server';

const flag = (name: string) => /^(1|true|yes|on)$/i.test(process.env[name] ?? '');
const num = (name: string) =>
	process.env[name] !== undefined && process.env[name] !== ''
		? Number(process.env[name])
		: undefined;

const behaviour: MockBehaviour = {
	deleteOnOpen: flag('MOCK_DELETE_ON_OPEN'),
	deleteOnClose: flag('MOCK_DELETE_ON_CLOSE'),
	deleteOnEof: flag('MOCK_DELETE_ON_EOF'),
	fstatUnsupported: flag('MOCK_FSTAT_UNSUPPORTED'),
	statUnsupported: flag('MOCK_STAT_UNSUPPORTED'),
	closeFails: flag('MOCK_CLOSE_FAILS'),
	shortReads: num('MOCK_SHORT_READS'),
	dropAfterBytes: num('MOCK_DROP_AFTER_BYTES'),
};

function hostKey(): string | undefined {
	const file = process.env.MOCK_HOST_KEY_FILE;
	if (!file) return undefined;
	if (!existsSync(file)) writeFileSync(file, utils.generateKeyPairSync('ed25519').private);
	return readFileSync(file, 'utf8');
}

function seed(server: RunningMockServer) {
	const csv = [
		'id,amount,date',
		...Array.from({ length: 2000 }, (_, i) => `${i},${(i * 1.5).toFixed(2)},2026-01-01`),
	].join('\n');
	const samples: Record<string, string | Buffer> = {
		'/outbox/report.csv': csv,
		'/outbox/statement.txt': 'Sample statement\n'.repeat(500),
		'/outbox/empty.dat': Buffer.alloc(0),
	};
	for (const [path, data] of Object.entries(samples)) {
		if (!server.fs.exists(path)) server.fs.writeFile(path, data);
	}
	server.fs.mkdirp('/inbox');
	server.fs.mkdirp('/archive');
}

async function main() {
	const server = await startMockServer({
		behaviour,
		port: num('MOCK_PORT') ?? 2222,
		host: process.env.MOCK_HOST ?? '0.0.0.0',
		username: process.env.MOCK_USER ?? 'test',
		password: process.env.MOCK_PASSWORD ?? 'test',
		hostKey: hostKey(),
		verbose: flag('MOCK_VERBOSE'),
	});
	seed(server);
	const active = Object.entries(behaviour)
		.filter(([, v]) => v)
		.map(([k, v]) => (v === true ? k : `${k}=${v}`));
	// eslint-disable-next-line no-console
	console.log(
		`Mock SFTP server on ${server.host}:${server.port} (user ${process.env.MOCK_USER ?? 'test'})\n` +
			`Host key fingerprint: SHA256:${server.hostKeyFingerprint}\n` +
			`Behaviour: ${active.length ? active.join(', ') : 'normal'}`,
	);
	const refill = num('MOCK_REFILL_SECONDS') ?? 30;
	if (refill > 0) setInterval(() => seed(server), refill * 1000).unref();
	const stop = async () => {
		await server.close();
		process.exit(0);
	};
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
}

void main();
