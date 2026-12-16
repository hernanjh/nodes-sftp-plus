import { createHash } from 'crypto';
import { Client } from 'ssh2';
import type { Algorithms, ConnectConfig, SFTPWrapper } from 'ssh2';

import { DebugLog } from './debug-log';
import { SftpPlusError, toSftpError } from './errors';
import { SftpSession } from './sftp-promises';

export type AuthType = 'password' | 'privateKey' | 'privateKeyPassphrase' | 'keyboardInteractive';

/** Decrypted values of the `sftpPlusApi` credential. */
export interface SftpPlusCredentials {
	host: string;
	port?: number;
	username: string;
	authType?: AuthType;
	password?: string;
	privateKey?: string;
	passphrase?: string;
	hostFingerprint?: string;
	readyTimeout?: number;
	keepaliveInterval?: number;
	keepaliveCountMax?: number;
	algorithmsKex?: string;
	algorithmsServerHostKey?: string;
	algorithmsCipher?: string;
	algorithmsHmac?: string;
	algorithmsCompress?: string;
}

export interface SftpConnection {
	client: Client;
	sftp: SftpSession;
	log: DebugLog;
	/** Close the SSH connection; never throws */
	end(): Promise<void>;
}

/**
 * Split a comma separated algorithm list. Empty / missing values yield `undefined`
 * so ssh2 keeps its defaults (other community nodes crash with `split` on undefined).
 */
export function parseAlgorithmList(value: unknown): string[] | undefined {
	if (typeof value !== 'string') return undefined;
	const list = value
		.split(/[\s,]+/)
		.map((s) => s.trim())
		.filter((s) => s.length > 0);
	return list.length > 0 ? list : undefined;
}

export function buildAlgorithms(credentials: SftpPlusCredentials): Algorithms | undefined {
	const algorithms: Record<string, string[]> = {};
	const map: Array<[keyof SftpPlusCredentials, string]> = [
		['algorithmsKex', 'kex'],
		['algorithmsServerHostKey', 'serverHostKey'],
		['algorithmsCipher', 'cipher'],
		['algorithmsHmac', 'hmac'],
		['algorithmsCompress', 'compress'],
	];
	for (const [field, key] of map) {
		const list = parseAlgorithmList(credentials[field]);
		if (list) algorithms[key] = list;
	}
	return Object.keys(algorithms).length > 0 ? (algorithms as Algorithms) : undefined;
}

/**
 * Normalize a "SHA256:xxxx" / "xxxx" / hex fingerprint for comparison.
 * Returns the base64 SHA-256 digest without padding.
 */
export function normalizeFingerprint(value: string): string {
	let fp = value.trim();
	if (/^SHA256:/i.test(fp)) fp = fp.slice(7);
	// Hex with or without colons (e.g. from other tools)
	const hex = fp.replace(/:/g, '');
	if (/^[0-9a-f]{64}$/i.test(hex)) fp = Buffer.from(hex, 'hex').toString('base64');
	return fp.replace(/=+$/, '');
}

export function fingerprintOf(hostKey: Buffer): string {
	return createHash('sha256').update(hostKey).digest('base64').replace(/=+$/, '');
}

/**
 * Restore a private key pasted as a single line (newlines lost in a text field)
 * into proper PEM / OpenSSH format. Multi-line keys are returned unchanged.
 */
export function normalizePrivateKey(key: string | undefined): string | undefined {
	if (!key) return undefined;
	let value = key.trim().replace(/\\n/g, '\n');
	if (value.includes('\n')) return value;
	const match = value.match(
		/^(-----BEGIN [A-Z0-9 ]+-----)\s*([\s\S]*?)\s*(-----END [A-Z0-9 ]+-----)$/,
	);
	if (!match) return value;
	const [, header, body, footer] = match;
	const lines = body.replace(/\s+/g, '').match(/.{1,64}/g) ?? [];
	value = [header, ...lines, footer].join('\n');
	return value;
}

export function buildConnectConfig(
	credentials: SftpPlusCredentials,
	log?: DebugLog,
	onHostKeyMismatch?: (actual: string) => void,
): ConnectConfig {
	if (!credentials.host) {
		throw new SftpPlusError('The credential has no host', { step: 'connect' });
	}
	const authType: AuthType = credentials.authType ?? 'password';
	const config: ConnectConfig = {
		host: credentials.host.trim(),
		port: Number(credentials.port) || 22,
		username: credentials.username,
		readyTimeout: Number(credentials.readyTimeout) || 20000,
		keepaliveInterval: Number(credentials.keepaliveInterval) || 0,
		keepaliveCountMax: Number(credentials.keepaliveCountMax) || 3,
	};

	if (authType === 'password') {
		config.password = credentials.password ?? '';
	} else if (authType === 'privateKey' || authType === 'privateKeyPassphrase') {
		config.privateKey = normalizePrivateKey(credentials.privateKey);
		if (!config.privateKey) {
			throw new SftpPlusError('The credential uses key authentication but has no private key', {
				step: 'connect',
			});
		}
		if (authType === 'privateKeyPassphrase' && credentials.passphrase) {
			config.passphrase = credentials.passphrase;
		}
	} else if (authType === 'keyboardInteractive') {
		config.tryKeyboard = true;
		// Some servers offer both methods; let ssh2 try password too.
		config.password = credentials.password ?? '';
	}

	const algorithms = buildAlgorithms(credentials);
	if (algorithms) config.algorithms = algorithms;

	if (credentials.hostFingerprint && credentials.hostFingerprint.trim() !== '') {
		const expected = normalizeFingerprint(credentials.hostFingerprint);
		config.hostVerifier = (key: Buffer) => {
			const actual = fingerprintOf(key);
			const ok = actual === expected;
			log?.add('HOSTKEY', `SHA256:${actual}`, ok ? 'matches expected fingerprint' : 'MISMATCH');
			if (!ok) onHostKeyMismatch?.(actual);
			return ok;
		};
	}
	return config;
}

/** Open an SSH connection and an SFTP channel. */
export async function connect(
	credentials: SftpPlusCredentials,
	options: { debug?: boolean; timeoutMs?: number; log?: DebugLog } = {},
): Promise<SftpConnection> {
	const log = options.log ?? new DebugLog(options.debug ?? false);
	let hostKeyMismatch: string | undefined;
	const config = buildConnectConfig(credentials, log, (actual) => {
		hostKeyMismatch = actual;
	});
	const client = new Client();
	const port = config.port ?? 22;
	const started = Date.now();

	if (config.tryKeyboard) {
		client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
			log.add('AUTH', `keyboard-interactive (${prompts.length} prompt(s))`);
			finish(prompts.map(() => credentials.password ?? ''));
		});
	}

	try {
		await new Promise<void>((resolve, reject) => {
			const onError = (err: Error) => {
				client.removeListener('ready', onReady);
				reject(err);
			};
			const onReady = () => {
				client.removeListener('error', onError);
				resolve();
			};
			client.once('ready', onReady);
			client.once('error', onError);
			client.connect(config);
		});
		log.add('CONNECT', `${config.host}:${port}`, 'ready', Date.now() - started);
	} catch (error) {
		log.add(
			'CONNECT',
			`${config.host}:${port}`,
			`error: ${(error as Error).message}`,
			Date.now() - started,
		);
		client.end();
		const reason = hostKeyMismatch
			? new Error(`Host key verification failed: server fingerprint is SHA256:${hostKeyMismatch}`)
			: error;
		return Promise.reject(toSftpError(reason, 'connect', { path: `${config.host}:${port}` }));
	}

	// Errors after "ready" (e.g. server drops the connection) must not crash n8n.
	client.on('error', (err) => log.add('CONNECTION', '', `error: ${err.message}`));

	let raw: SFTPWrapper;
	try {
		raw = await new Promise<SFTPWrapper>((resolve, reject) =>
			client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp))),
		);
	} catch (error) {
		client.end();
		return Promise.reject(toSftpError(error, 'connect', { path: 'sftp subsystem' }));
	}

	const sftp = new SftpSession(raw, log, options.timeoutMs ?? 30000);
	return {
		client,
		sftp,
		log,
		end: async () => {
			await new Promise<void>((resolve) => {
				const timer = setTimeout(resolve, 2000);
				client.once('close', () => {
					clearTimeout(timer);
					resolve();
				});
				try {
					client.end();
				} catch (error) {
					log.add('DISCONNECT', '', `error: ${(error as Error).message}`);
					clearTimeout(timer);
					resolve();
				}
			});
		},
	};
}
