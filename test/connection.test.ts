import { utils } from 'ssh2';
import { afterEach, describe, expect, it } from 'vitest';

import {
	buildAlgorithms,
	buildConnectConfig,
	connect,
	normalizeFingerprint,
	normalizePrivateKey,
	parseAlgorithmList,
} from '../nodes/SftpPlus/lib/connection';
import type { SftpPlusCredentials } from '../nodes/SftpPlus/lib/connection';
import { DebugLog, redact } from '../nodes/SftpPlus/lib/debug-log';
import { expandPathTokens } from '../nodes/SftpPlus/lib/download';
import { globToRegExp, parseMode } from '../nodes/SftpPlus/lib/operations';
import { credentialsFor } from './helpers';
import { startMockServer } from './mock-server/server';
import type { RunningMockServer } from './mock-server/server';

let server: RunningMockServer | undefined;
afterEach(async () => {
	await server?.close();
	server = undefined;
});

async function canConnect(creds: SftpPlusCredentials) {
	const conn = await connect(creds, { timeoutMs: 5000 });
	const home = await conn.sftp.realpath('.');
	await conn.end();
	return home;
}

describe('authentication', () => {
	it('password', async () => {
		server = await startMockServer();
		await expect(canConnect(credentialsFor(server))).resolves.toBe('/');
	});

	it('wrong password fails at the connect step with a suggestion', async () => {
		server = await startMockServer();
		await expect(canConnect(credentialsFor(server, { password: 'nope' }))).rejects.toMatchObject({
			step: 'connect',
			suggestion: expect.stringMatching(/password|key/i),
		});
	});

	it('keyboard-interactive', async () => {
		server = await startMockServer();
		await expect(
			canConnect(credentialsFor(server, { authType: 'keyboardInteractive', password: 'test' })),
		).resolves.toBe('/');
	});

	it('private key (also pasted on a single line)', async () => {
		const keys = utils.generateKeyPairSync('ed25519');
		server = await startMockServer({ publicKey: keys.public });
		const oneLine = keys.private.replace(/\n/g, ' ');
		await expect(
			canConnect(
				credentialsFor(server, { authType: 'privateKey', password: '', privateKey: oneLine }),
			),
		).resolves.toBe('/');
	});

	it('encrypted private key with passphrase', async () => {
		const keys = utils.generateKeyPairSync('ed25519', {
			passphrase: 'secret-pass',
			cipher: 'aes256-cbc',
			rounds: 4,
		});
		server = await startMockServer({ publicKey: keys.public });
		await expect(
			canConnect(
				credentialsFor(server, {
					authType: 'privateKeyPassphrase',
					privateKey: keys.private,
					passphrase: 'secret-pass',
				}),
			),
		).resolves.toBe('/');
	});
});

describe('host key fingerprint', () => {
	it('accepts the right fingerprint', async () => {
		server = await startMockServer();
		await expect(
			canConnect(
				credentialsFor(server, { hostFingerprint: `SHA256:${server.hostKeyFingerprint}` }),
			),
		).resolves.toBe('/');
	});

	it('rejects a different fingerprint and reports the actual one', async () => {
		server = await startMockServer();
		const wrong = 'SHA256:' + Buffer.alloc(32, 1).toString('base64').replace(/=+$/, '');
		await expect(
			canConnect(credentialsFor(server, { hostFingerprint: wrong })),
		).rejects.toMatchObject({
			step: 'connect',
			message: expect.stringContaining(server.hostKeyFingerprint),
		});
	});

	it('normalizes hex and SHA256: forms', () => {
		const b64 = Buffer.alloc(32, 7).toString('base64');
		const hex = Buffer.alloc(32, 7).toString('hex').match(/../g)!.join(':');
		expect(normalizeFingerprint(`SHA256:${b64}`)).toBe(b64.replace(/=+$/, ''));
		expect(normalizeFingerprint(hex)).toBe(b64.replace(/=+$/, ''));
	});
});

describe('config building', () => {
	it('empty algorithm fields keep ssh2 defaults instead of crashing', () => {
		expect(parseAlgorithmList(undefined)).toBeUndefined();
		expect(parseAlgorithmList('')).toBeUndefined();
		expect(parseAlgorithmList(' , ')).toBeUndefined();
		expect(parseAlgorithmList('aes128-ctr, aes256-ctr')).toEqual(['aes128-ctr', 'aes256-ctr']);
		const config = buildConnectConfig({
			host: 'sftp.example.com',
			username: 'u',
			password: 'p',
			algorithmsKex: '',
			algorithmsCipher: undefined,
		});
		expect(config.algorithms).toBeUndefined();
		expect(config.port).toBe(22);
	});

	it('maps algorithm fields', () => {
		expect(
			buildAlgorithms({
				host: 'h',
				username: 'u',
				algorithmsKex: 'diffie-hellman-group14-sha1',
				algorithmsServerHostKey: 'ssh-rsa',
			}),
		).toEqual({ kex: ['diffie-hellman-group14-sha1'], serverHostKey: ['ssh-rsa'] });
	});

	it('connects with an explicit algorithm list', async () => {
		server = await startMockServer();
		await expect(
			canConnect(
				credentialsFor(server, { algorithmsCipher: 'aes128-ctr', algorithmsHmac: 'hmac-sha2-256' }),
			),
		).resolves.toBe('/');
	});

	it('restores single-line PEM keys', () => {
		const key = normalizePrivateKey(
			'-----BEGIN OPENSSH PRIVATE KEY----- ' +
				'A'.repeat(100) +
				' -----END OPENSSH PRIVATE KEY-----',
		)!;
		expect(key.split('\n')).toHaveLength(4);
	});
});

describe('helpers', () => {
	it('glob patterns', () => {
		expect(globToRegExp('*.csv').test('report.csv')).toBe(true);
		expect(globToRegExp('*.csv').test('report.csv.pgp')).toBe(false);
		expect(globToRegExp('report_??.{csv,txt}').test('report_01.txt')).toBe(true);
		expect(globToRegExp('[!a]*').test('abc')).toBe(false);
	});

	it('path tokens', () => {
		const now = new Date(2026, 0, 2, 3, 4, 5);
		expect(expandPathTokens('/archive/{date}/{name}', 'x.csv', now)).toBe(
			'/archive/2026-01-02/x.csv',
		);
		expect(expandPathTokens('/archive/', 'x.csv', now)).toBe('/archive/x.csv');
		expect(expandPathTokens('/a/{datetime}-{name}', 'x', now)).toBe('/a/20260102-030405-x');
	});

	it('octal permissions', () => {
		expect(parseMode('0644')).toBe(0o644);
		expect(parseMode('755')).toBe(0o755);
		expect(parseMode('')).toBeUndefined();
		expect(() => parseMode('rw-')).toThrow(/octal/);
	});

	it('redacts secrets in debug text', () => {
		expect(redact('password=hunter2 ok')).toBe('password= [REDACTED] ok');
		expect(
			redact('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'),
		).toBe('[REDACTED]');
		const log = new DebugLog(true);
		log.add('AUTH', 'passphrase: s3cret');
		expect(JSON.stringify(log.toJSON())).not.toContain('s3cret');
	});
});
