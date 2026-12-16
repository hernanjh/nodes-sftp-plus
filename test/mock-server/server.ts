/**
 * In-memory SFTP server with configurable "odd" behaviours, built on ssh2's
 * server mode. It reproduces MFT servers that delete files on download so every
 * read strategy can be tested without a real server.
 */
import { timingSafeEqual } from 'crypto';
import { Server, utils } from 'ssh2';
import type { Connection, ParsedKey, SFTPWrapper, ServerConfig } from 'ssh2';

const { STATUS_CODE, OPEN_MODE } = utils.sftp;

export interface MockBehaviour {
	/** OPEN for read removes the directory entry (the handle keeps serving data) */
	deleteOnOpen?: boolean;
	/** CLOSE removes the file */
	deleteOnClose?: boolean;
	/** Delivering the last byte removes the file */
	deleteOnEof?: boolean;
	/** FSTAT answers FAILURE "Attributes N/A for target" */
	fstatUnsupported?: boolean;
	/** STAT, LSTAT and FSTAT answer FAILURE; only READDIR reports sizes */
	statUnsupported?: boolean;
	/** CLOSE answers NO_SUCH_FILE */
	closeFails?: boolean;
	/** Max bytes returned per READ (true = 1000) */
	shortReads?: boolean | number;
	/** Drop the connection after delivering N bytes (per connection) */
	dropAfterBytes?: number;
}

export interface MockReadRecord {
	path: string;
	offset: number;
	length: number;
	/** offset >= file size at the time of the READ */
	beyondSize: boolean;
}

export interface MockStats {
	opens: Record<string, number>;
	reads: MockReadRecord[];
	requests: string[];
}

interface FileNode {
	type: 'file';
	data: Buffer;
	mode: number;
	mtime: number;
	atime: number;
}
interface DirNode {
	type: 'dir';
	mode: number;
	mtime: number;
	atime: number;
}
type FsNode = FileNode | DirNode;

interface FileHandle {
	kind: 'file';
	path: string;
	/** Snapshot of the content, still served after the entry is deleted */
	data: Buffer;
	write: boolean;
	gone: boolean;
}
interface DirHandle {
	kind: 'dir';
	path: string;
	done: boolean;
}

export interface MockServerOptions {
	behaviour?: MockBehaviour;
	username?: string;
	password?: string;
	/** OpenSSH public key accepted for publickey auth */
	publicKey?: string;
	hostKey?: string | Buffer;
	port?: number;
	host?: string;
	/** Print requests to stdout (CLI use) */
	verbose?: boolean;
}

export class MockFs {
	readonly nodes = new Map<string, FsNode>();

	constructor() {
		const now = Math.floor(Date.now() / 1000);
		this.nodes.set('/', { type: 'dir', mode: 0o040755, mtime: now, atime: now });
	}

	static normalize(path: string): string {
		const parts: string[] = [];
		for (const part of (path.startsWith('/') ? path : `/${path}`).split('/')) {
			if (part === '' || part === '.') continue;
			if (part === '..') parts.pop();
			else parts.push(part);
		}
		return `/${parts.join('/')}`;
	}

	static parent(path: string): string {
		const idx = path.lastIndexOf('/');
		return idx <= 0 ? '/' : path.slice(0, idx);
	}

	mkdirp(path: string): void {
		const p = MockFs.normalize(path);
		if (this.nodes.has(p)) return;
		this.mkdirp(MockFs.parent(p));
		const now = Math.floor(Date.now() / 1000);
		this.nodes.set(p, { type: 'dir', mode: 0o040755, mtime: now, atime: now });
	}

	writeFile(path: string, data: Buffer | string, mode = 0o100644): void {
		const p = MockFs.normalize(path);
		this.mkdirp(MockFs.parent(p));
		const now = Math.floor(Date.now() / 1000);
		this.nodes.set(p, {
			type: 'file',
			data: Buffer.isBuffer(data) ? data : Buffer.from(data),
			mode,
			mtime: now,
			atime: now,
		});
	}

	readFile(path: string): Buffer | undefined {
		const node = this.nodes.get(MockFs.normalize(path));
		return node?.type === 'file' ? node.data : undefined;
	}

	exists(path: string): boolean {
		return this.nodes.has(MockFs.normalize(path));
	}

	children(path: string): Array<[string, FsNode]> {
		const p = MockFs.normalize(path);
		const prefix = p === '/' ? '/' : `${p}/`;
		const out: Array<[string, FsNode]> = [];
		for (const [key, node] of this.nodes) {
			if (key !== p && key.startsWith(prefix) && !key.slice(prefix.length).includes('/')) {
				out.push([key.slice(prefix.length), node]);
			}
		}
		return out.sort(([a], [b]) => a.localeCompare(b));
	}
}

function attrsOf(node: FsNode) {
	return {
		mode: node.mode,
		uid: 1000,
		gid: 1000,
		size: node.type === 'file' ? node.data.length : 4096,
		atime: node.atime,
		mtime: node.mtime,
	};
}

function longnameOf(name: string, node: FsNode): string {
	const perms = (m: number) =>
		['r', 'w', 'x', 'r', 'w', 'x', 'r', 'w', 'x']
			.map((c, i) => ((m >> (8 - i)) & 1 ? c : '-'))
			.join('');
	const type = node.type === 'dir' ? 'd' : '-';
	const size = node.type === 'file' ? node.data.length : 4096;
	return `${type}${perms(node.mode)}    1 user     group    ${String(size).padStart(8)} Jan  1 00:00 ${name}`;
}

export interface RunningMockServer {
	port: number;
	host: string;
	fs: MockFs;
	stats: MockStats;
	behaviour: MockBehaviour;
	hostKeyFingerprint: string;
	resetStats(): void;
	close(): Promise<void>;
}

function safeEqual(a: string, b: string): boolean {
	const ba = Buffer.from(a);
	const bb = Buffer.from(b);
	return ba.length === bb.length && timingSafeEqual(ba, bb);
}

let cachedHostKey: string | undefined;
function defaultHostKey(): string {
	if (!cachedHostKey) cachedHostKey = utils.generateKeyPairSync('ed25519').private;
	return cachedHostKey;
}

export async function startMockServer(options: MockServerOptions = {}): Promise<RunningMockServer> {
	const behaviour: MockBehaviour = { ...(options.behaviour ?? {}) };
	const username = options.username ?? 'test';
	const password = options.password ?? 'test';
	const fs = new MockFs();
	const stats: MockStats = { opens: {}, reads: [], requests: [] };
	const hostKey = options.hostKey ?? defaultHostKey();
	const parsedHostKey = utils.parseKey(hostKey) as ParsedKey;
	const { createHash } = await import('crypto');
	const hostKeyFingerprint = createHash('sha256')
		.update(parsedHostKey.getPublicSSH())
		.digest('base64')
		.replace(/=+$/, '');
	const allowedPubKey = options.publicKey
		? (utils.parseKey(options.publicKey) as ParsedKey)
		: undefined;
	const log = (msg: string) => {
		stats.requests.push(msg);
		// eslint-disable-next-line no-console
		if (options.verbose) console.log(`[mock-sftp] ${msg}`);
	};
	const maxPerRead = behaviour.shortReads === true ? 1000 : Number(behaviour.shortReads) || 0;

	const config: ServerConfig = { hostKeys: [hostKey] };
	const server = new Server(config, (client: Connection) => {
		let served = 0;
		let dropped = false;

		client.on('authentication', (ctx) => {
			if (ctx.username !== username) return ctx.reject();
			if (ctx.method === 'password') {
				return safeEqual(ctx.password, password) ? ctx.accept() : ctx.reject();
			}
			if (ctx.method === 'keyboard-interactive') {
				return ctx.prompt([{ prompt: 'Password: ', echo: false }], (answers) =>
					answers[0] !== undefined && safeEqual(answers[0], password) ? ctx.accept() : ctx.reject(),
				);
			}
			if (ctx.method === 'publickey' && allowedPubKey) {
				const same =
					ctx.key.algo === allowedPubKey.type &&
					Buffer.compare(ctx.key.data, allowedPubKey.getPublicSSH()) === 0;
				if (!same) return ctx.reject();
				if (ctx.signature && ctx.blob) {
					return allowedPubKey.verify(ctx.blob, ctx.signature, ctx.hashAlgo) === true
						? ctx.accept()
						: ctx.reject();
				}
				return ctx.accept(); // pre-check without signature
			}
			const methods: Array<'password' | 'keyboard-interactive' | 'publickey'> = [
				'password',
				'keyboard-interactive',
			];
			if (allowedPubKey) methods.push('publickey');
			return ctx.reject(methods);
		});

		client.on('error', () => undefined);

		client.on('ready', () => {
			client.on('session', (acceptSession) => {
				const session = acceptSession();
				session.on('sftp', (acceptSftp) => {
					const sftp: SFTPWrapper = acceptSftp();
					attachSftpHandlers(sftp);
				});
			});
		});

		const drop = () => {
			if (dropped) return;
			dropped = true;
			log('DROP connection');
			setImmediate(() => client.end());
		};

		function attachSftpHandlers(sftp: SFTPWrapper) {
			const handles = new Map<number, FileHandle | DirHandle>();
			let nextHandle = 1;
			const newHandle = (h: FileHandle | DirHandle) => {
				const id = nextHandle++;
				handles.set(id, h);
				const buf = Buffer.alloc(4);
				buf.writeUInt32BE(id, 0);
				return buf;
			};
			const getHandle = (buf: Buffer) =>
				buf.length === 4 ? handles.get(buf.readUInt32BE(0)) : undefined;
			const deleteFile = (path: string, why: string) => {
				if (fs.nodes.get(path)?.type === 'file') {
					fs.nodes.delete(path);
					log(`DELETE ${path} (${why})`);
				}
				for (const h of handles.values()) if (h.kind === 'file' && h.path === path) h.gone = true;
			};

			sftp.on('OPEN', (reqid, filename, flags) => {
				const path = MockFs.normalize(filename);
				const writing = (flags & OPEN_MODE.WRITE) !== 0;
				log(`OPEN ${path} ${writing ? 'w' : 'r'}`);
				if (writing) {
					const existing = fs.nodes.get(path);
					if (existing?.type === 'dir')
						return sftp.status(reqid, STATUS_CODE.FAILURE, 'Is a directory');
					if (!fs.exists(MockFs.parent(path))) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
					if (existing && flags & OPEN_MODE.EXCL)
						return sftp.status(reqid, STATUS_CODE.FAILURE, 'File exists');
					if (!existing || flags & OPEN_MODE.TRUNC) fs.writeFile(path, Buffer.alloc(0));
					return sftp.handle(
						reqid,
						newHandle({ kind: 'file', path, data: Buffer.alloc(0), write: true, gone: false }),
					);
				}
				const node = fs.nodes.get(path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				if (node.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Is a directory');
				stats.opens[path] = (stats.opens[path] ?? 0) + 1;
				const handle = newHandle({
					kind: 'file',
					path,
					data: node.data,
					write: false,
					gone: false,
				});
				if (behaviour.deleteOnOpen) deleteFile(path, 'deleteOnOpen');
				return sftp.handle(reqid, handle);
			});

			sftp.on('READ', (reqid, handleBuf, offset, length) => {
				const h = getHandle(handleBuf);
				if (!h || h.kind !== 'file')
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
				const size = h.data.length;
				stats.reads.push({ path: h.path, offset, length, beyondSize: offset >= size });
				log(`READ ${h.path} off=${offset} len=${length}`);
				if (dropped) return;
				if (offset >= size) {
					return h.gone
						? sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file')
						: sftp.status(reqid, STATUS_CODE.EOF);
				}
				let n = Math.min(length, size - offset);
				if (maxPerRead > 0) n = Math.min(n, maxPerRead);
				if (behaviour.dropAfterBytes !== undefined) {
					const left = behaviour.dropAfterBytes - served;
					if (left <= 0) return drop();
					n = Math.min(n, left);
				}
				served += n;
				sftp.data(reqid, h.data.subarray(offset, offset + n));
				if (behaviour.deleteOnEof && offset + n >= size) deleteFile(h.path, 'deleteOnEof');
				if (behaviour.dropAfterBytes !== undefined && served >= behaviour.dropAfterBytes) drop();
			});

			sftp.on('WRITE', (reqid, handleBuf, offset, data) => {
				const h = getHandle(handleBuf);
				if (!h || h.kind !== 'file' || !h.write)
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
				const node = fs.nodes.get(h.path);
				if (!node || node.type !== 'file') return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
				const end = offset + data.length;
				if (node.data.length < end) {
					const grown = Buffer.alloc(end);
					node.data.copy(grown);
					node.data = grown;
				}
				data.copy(node.data, offset);
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('FSTAT', (reqid, handleBuf) => {
				const h = getHandle(handleBuf);
				log(`FSTAT ${h?.path}`);
				if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
				if (behaviour.fstatUnsupported || behaviour.statUnsupported) {
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Attributes N/A for target');
				}
				if (h.kind === 'file' && h.gone)
					return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				const node = fs.nodes.get(h.path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
				return sftp.attrs(reqid, attrsOf(node));
			});

			const statHandler = (kind: 'STAT' | 'LSTAT') => (reqid: number, filename: string) => {
				const path = MockFs.normalize(filename);
				log(`${kind} ${path}`);
				if (behaviour.statUnsupported)
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Attributes N/A for target');
				const node = fs.nodes.get(path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				return sftp.attrs(reqid, attrsOf(node));
			};
			sftp.on('STAT', statHandler('STAT'));
			sftp.on('LSTAT', statHandler('LSTAT'));

			sftp.on('CLOSE', (reqid, handleBuf) => {
				const h = getHandle(handleBuf);
				log(`CLOSE ${h?.path}`);
				if (!h) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
				handles.delete(handleBuf.readUInt32BE(0));
				if (h.kind === 'file' && !h.write) {
					if (behaviour.deleteOnClose) deleteFile(h.path, 'deleteOnClose');
					if (behaviour.closeFails)
						return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				}
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('OPENDIR', (reqid, filename) => {
				const path = MockFs.normalize(filename);
				log(`OPENDIR ${path}`);
				const node = fs.nodes.get(path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				if (node.type !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Not a directory');
				return sftp.handle(reqid, newHandle({ kind: 'dir', path, done: false }));
			});

			sftp.on('READDIR', (reqid, handleBuf) => {
				const h = getHandle(handleBuf);
				if (!h || h.kind !== 'dir')
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Invalid handle');
				if (h.done) return sftp.status(reqid, STATUS_CODE.EOF);
				h.done = true;
				const entries = fs.children(h.path).map(([name, node]) => ({
					filename: name,
					longname: longnameOf(name, node),
					attrs: attrsOf(node),
				}));
				if (entries.length === 0) return sftp.status(reqid, STATUS_CODE.EOF);
				return sftp.name(reqid, entries);
			});

			sftp.on('REALPATH', (reqid, filename) => {
				const path = MockFs.normalize(filename);
				return sftp.name(reqid, [{ filename: path, longname: path, attrs: {} as never }]);
			});

			sftp.on('REMOVE', (reqid, filename) => {
				const path = MockFs.normalize(filename);
				log(`REMOVE ${path}`);
				const node = fs.nodes.get(path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				if (node.type !== 'file') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Is a directory');
				deleteFile(path, 'REMOVE');
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('RMDIR', (reqid, filename) => {
				const path = MockFs.normalize(filename);
				log(`RMDIR ${path}`);
				const node = fs.nodes.get(path);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				if (node.type !== 'dir') return sftp.status(reqid, STATUS_CODE.FAILURE, 'Not a directory');
				if (fs.children(path).length > 0)
					return sftp.status(reqid, STATUS_CODE.FAILURE, 'Directory not empty');
				fs.nodes.delete(path);
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('MKDIR', (reqid, filename) => {
				const path = MockFs.normalize(filename);
				log(`MKDIR ${path}`);
				if (fs.exists(path)) return sftp.status(reqid, STATUS_CODE.FAILURE, 'File exists');
				if (!fs.exists(MockFs.parent(path))) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
				fs.mkdirp(path);
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('RENAME', (reqid, oldName, newName) => {
				const from = MockFs.normalize(oldName);
				const to = MockFs.normalize(newName);
				log(`RENAME ${from} -> ${to}`);
				const node = fs.nodes.get(from);
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE, 'No such file');
				// SFTP v3 semantics: fail when the target exists
				if (fs.exists(to)) return sftp.status(reqid, STATUS_CODE.FAILURE, 'Target exists');
				if (!fs.exists(MockFs.parent(to))) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
				const moves: Array<[string, FsNode]> = [];
				for (const [key, n] of fs.nodes) {
					if (key === from || key.startsWith(`${from}/`)) moves.push([key, n]);
				}
				for (const [key] of moves) fs.nodes.delete(key);
				for (const [key, n] of moves) fs.nodes.set(to + key.slice(from.length), n);
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('SETSTAT', (reqid, filename, attrs) => {
				const node = fs.nodes.get(MockFs.normalize(filename));
				if (!node) return sftp.status(reqid, STATUS_CODE.NO_SUCH_FILE);
				if (typeof attrs.mode === 'number')
					node.mode = (node.mode & ~0o7777) | (attrs.mode & 0o7777);
				return sftp.status(reqid, STATUS_CODE.OK);
			});

			sftp.on('FSETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
			sftp.on('READLINK', (reqid) => sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED));
			sftp.on('SYMLINK', (reqid) => sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED));
		}
	});

	const host = options.host ?? '127.0.0.1';
	await new Promise<void>((resolve) => server.listen(options.port ?? 0, host, resolve));
	const address = server.address();
	const port = typeof address === 'object' && address ? address.port : 0;

	return {
		port,
		host,
		fs,
		stats,
		behaviour,
		hostKeyFingerprint,
		resetStats() {
			stats.opens = {};
			stats.reads = [];
			stats.requests = [];
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
				// Close lingering client connections
				(
					server as unknown as { _srv?: { closeAllConnections?: () => void } }
				)._srv?.closeAllConnections?.();
				setTimeout(resolve, 500);
			}),
	};
}
