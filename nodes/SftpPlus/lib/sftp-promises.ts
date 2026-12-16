import type { SFTPWrapper, Stats, FileEntry, OpenMode } from 'ssh2';

import type { DebugLog } from './debug-log';
import type { DirectoryEntry, FileAttributes, SftpLike } from './types';

/**
 * Promise wrappers around ssh2's raw SFTP API, with a per-request timeout and
 * a protocol trace. Each method maps to exactly one SFTP request, so the debug
 * log mirrors what goes over the wire.
 */
export class SftpSession implements SftpLike {
	/** Set once the SFTP channel is gone: further requests fail immediately. */
	private closedReason: string | undefined;

	constructor(
		readonly raw: SFTPWrapper,
		private readonly log: DebugLog,
		private readonly timeoutMs: number,
	) {
		const markClosed = (why: string) => () => {
			if (!this.closedReason) this.closedReason = why;
		};
		raw.on('close', markClosed('SFTP channel closed by the server or the network'));
		raw.on('end', markClosed('SFTP channel ended'));
	}

	get isClosed(): boolean {
		return this.closedReason !== undefined;
	}

	private call<T>(
		op: string,
		detail: string,
		invoke: (cb: (err: Error | null | undefined, value?: T) => void) => void,
		describe?: (value: T) => string,
	): Promise<T> {
		return this.log.trace(
			op,
			detail,
			() =>
				new Promise<T>((resolve, reject) => {
					if (this.closedReason) {
						const err = new Error(`Connection lost: ${this.closedReason}`) as Error & {
							code: string;
						};
						err.code = 'ECONNRESET';
						reject(err);
						return;
					}
					let settled = false;
					const timer =
						this.timeoutMs > 0
							? setTimeout(() => {
									if (settled) return;
									settled = true;
									const err = new Error(`${op} timed out after ${this.timeoutMs} ms`) as Error & {
										code: string;
									};
									err.code = 'ETIMEDOUT';
									reject(err);
								}, this.timeoutMs)
							: undefined;
					invoke((err, value) => {
						if (settled) return;
						settled = true;
						if (timer) clearTimeout(timer);
						if (err) reject(err);
						else resolve(value as T);
					});
				}),
			describe,
		);
	}

	open(path: string, flags: string, mode?: number): Promise<Buffer> {
		return this.call<Buffer>(
			'OPEN',
			`${path} flags=${flags}`,
			(cb) => {
				if (mode === undefined) this.raw.open(path, flags as OpenMode, cb);
				else this.raw.open(path, flags as OpenMode, { mode }, cb);
			},
			() => 'handle',
		);
	}

	read(handle: Buffer, length: number, position: number): Promise<Buffer> {
		// A fresh buffer per request: concurrent READs must never share memory.
		const buffer = Buffer.allocUnsafe(length);
		return this.call<Buffer>(
			'READ',
			`off=${position} len=${length}`,
			(cb) =>
				this.raw.read(handle, buffer, 0, length, position, (err, bytesRead) => {
					if (err) cb(err);
					else cb(undefined, buffer.subarray(0, bytesRead));
				}),
			(data) => (data.length === 0 ? 'EOF' : `${data.length} bytes`),
		);
	}

	write(handle: Buffer, data: Buffer, position: number): Promise<void> {
		return this.call<void>('WRITE', `off=${position} len=${data.length}`, (cb) =>
			this.raw.write(handle, data, 0, data.length, position, (err) => cb(err)),
		);
	}

	close(handle: Buffer): Promise<void> {
		return this.call<void>('CLOSE', '', (cb) => this.raw.close(handle, (err) => cb(err)));
	}

	lstat(path: string): Promise<FileAttributes> {
		return this.call<FileAttributes>(
			'LSTAT',
			path,
			(cb) => this.raw.lstat(path, (err, stats) => cb(err, stats && toAttrs(stats))),
			describeAttrs,
		);
	}

	stat(path: string): Promise<FileAttributes> {
		return this.call<FileAttributes>(
			'STAT',
			path,
			(cb) => this.raw.stat(path, (err, stats) => cb(err, stats && toAttrs(stats))),
			describeAttrs,
		);
	}

	fstat(handle: Buffer): Promise<FileAttributes> {
		return this.call<FileAttributes>(
			'FSTAT',
			'handle',
			(cb) => this.raw.fstat(handle, (err, stats) => cb(err, stats && toAttrs(stats))),
			describeAttrs,
		);
	}

	readdir(path: string): Promise<DirectoryEntry[]> {
		return this.call<DirectoryEntry[]>(
			'READDIR',
			path,
			(cb) =>
				this.raw.readdir(path, (err, list) =>
					cb(err, list && list.map((entry: FileEntry) => toEntry(entry))),
				),
			(list) => `${list.length} entries`,
		);
	}

	realpath(path: string): Promise<string> {
		return this.call<string>(
			'REALPATH',
			path,
			(cb) => this.raw.realpath(path, cb),
			(p) => p,
		);
	}

	unlink(path: string): Promise<void> {
		return this.call<void>('REMOVE', path, (cb) => this.raw.unlink(path, (err) => cb(err)));
	}

	rmdir(path: string): Promise<void> {
		return this.call<void>('RMDIR', path, (cb) => this.raw.rmdir(path, (err) => cb(err)));
	}

	mkdir(path: string, mode?: number): Promise<void> {
		return this.call<void>('MKDIR', path, (cb) => {
			if (mode === undefined) this.raw.mkdir(path, (err) => cb(err));
			else this.raw.mkdir(path, { mode }, (err) => cb(err));
		});
	}

	rename(from: string, to: string): Promise<void> {
		return this.call<void>('RENAME', `${from} -> ${to}`, (cb) =>
			this.raw.rename(from, to, (err) => cb(err)),
		);
	}

	posixRename(from: string, to: string): Promise<void> {
		return this.call<void>('POSIX-RENAME', `${from} -> ${to}`, (cb) => {
			try {
				this.raw.ext_openssh_rename(from, to, (err) => cb(err));
			} catch (error) {
				// ssh2 throws synchronously when the server did not advertise the extension
				cb(error as Error);
			}
		});
	}

	chmod(path: string, mode: number): Promise<void> {
		return this.call<void>('SETSTAT', `${path} mode=${mode.toString(8)}`, (cb) =>
			this.raw.chmod(path, mode, (err) => cb(err)),
		);
	}
}

function toAttrs(stats: Stats | FileAttributes): FileAttributes {
	return {
		size: stats.size,
		mode: stats.mode,
		uid: stats.uid,
		gid: stats.gid,
		atime: stats.atime,
		mtime: stats.mtime,
	};
}

function toEntry(entry: FileEntry): DirectoryEntry {
	return { filename: entry.filename, longname: entry.longname, attrs: toAttrs(entry.attrs) };
}

function describeAttrs(attrs: FileAttributes): string {
	return `size=${attrs.size ?? 'n/a'} mode=${attrs.mode !== undefined ? attrs.mode.toString(8) : 'n/a'}`;
}

/** POSIX file-type helpers for the `mode` attribute. */
const S_IFMT = 0o170000;
export const isDirectory = (mode?: number) => mode !== undefined && (mode & S_IFMT) === 0o040000;
export const isSymlink = (mode?: number) => mode !== undefined && (mode & S_IFMT) === 0o120000;
export const isRegularFile = (mode?: number) => mode !== undefined && (mode & S_IFMT) === 0o100000;

export function fileType(mode?: number): 'file' | 'directory' | 'symlink' | 'other' | 'unknown' {
	if (mode === undefined) return 'unknown';
	if (isRegularFile(mode)) return 'file';
	if (isDirectory(mode)) return 'directory';
	if (isSymlink(mode)) return 'symlink';
	return 'other';
}

/** "rwxr-x---" style rights split per class, like the native FTP node. */
export function rights(mode?: number): { user: string; group: string; other: string } | undefined {
	if (mode === undefined) return undefined;
	const part = (bits: number) =>
		`${bits & 4 ? 'r' : ''}${bits & 2 ? 'w' : ''}${bits & 1 ? 'x' : ''}`;
	return { user: part((mode >> 6) & 7), group: part((mode >> 3) & 7), other: part(mode & 7) };
}

export function joinRemote(dir: string, name: string): string {
	if (dir === '' || dir === '.') return name;
	return dir.endsWith('/') ? `${dir}${name}` : `${dir}/${name}`;
}

export function dirname(path: string): string {
	const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
	const idx = trimmed.lastIndexOf('/');
	if (idx < 0) return '.';
	if (idx === 0) return '/';
	return trimmed.slice(0, idx);
}

export function basename(path: string): string {
	const trimmed = path.length > 1 && path.endsWith('/') ? path.slice(0, -1) : path;
	const idx = trimmed.lastIndexOf('/');
	return idx < 0 ? trimmed : trimmed.slice(idx + 1);
}
