import type { Readable } from 'stream';

import type { DebugLog } from './debug-log';
import { SftpPlusError, errorMessage, isNoSuchFile } from './errors';
import { basename, dirname, fileType, isDirectory, joinRemote, rights } from './sftp-promises';
import { annotate } from './strategies/common';
import type { FileAttributes, SftpLike } from './types';

/* ------------------------------------------------------------------ List */

export interface ListOptions {
	pattern?: string;
	onlyFiles?: boolean;
	recursive?: boolean;
	/** Max depth when recursive (1 = only the given directory) */
	maxDepth?: number;
	includeHidden?: boolean;
}

export interface ListedEntry {
	name: string;
	path: string;
	type: ReturnType<typeof fileType>;
	size?: number;
	modifyTime?: string;
	accessTime?: string;
	rights?: { user: string; group: string; other: string };
	mode?: string;
	uid?: number;
	gid?: number;
	longname?: string;
}

/** Convert a shell glob (`*`, `?`, `[abc]`, `{a,b}`) into an anchored RegExp. */
export function globToRegExp(glob: string, caseInsensitive = false): RegExp {
	let re = '';
	let inGroup = false;
	for (let i = 0; i < glob.length; i++) {
		const c = glob[i];
		switch (c) {
			case '*':
				re += '.*';
				break;
			case '?':
				re += '.';
				break;
			case '[': {
				const end = glob.indexOf(']', i + 1);
				if (end > i + 1) {
					let cls = glob.slice(i + 1, end).replace(/\\/g, '\\\\');
					if (cls.startsWith('!')) cls = `^${cls.slice(1)}`;
					re += `[${cls}]`;
					i = end;
				} else {
					re += '\\[';
				}
				break;
			}
			case '{':
				inGroup = true;
				re += '(?:';
				break;
			case '}':
				if (inGroup) {
					inGroup = false;
					re += ')';
				} else re += '\\}';
				break;
			case ',':
				re += inGroup ? '|' : ',';
				break;
			default:
				re += c.replace(/[.+^$()|\\]/g, '\\$&');
		}
	}
	return new RegExp(`^${re}$`, caseInsensitive ? 'i' : '');
}

function toIso(seconds?: number): string | undefined {
	return typeof seconds === 'number' ? new Date(seconds * 1000).toISOString() : undefined;
}

export function describeEntry(
	name: string,
	path: string,
	attrs: FileAttributes,
	longname?: string,
): ListedEntry {
	let type = fileType(attrs.mode);
	// Some servers omit permissions; infer from the ls-style long name.
	if (type === 'unknown' && longname) {
		if (longname.startsWith('d')) type = 'directory';
		else if (longname.startsWith('l')) type = 'symlink';
		else if (longname.startsWith('-')) type = 'file';
	}
	return {
		name,
		path,
		type,
		size: attrs.size,
		modifyTime: toIso(attrs.mtime),
		accessTime: toIso(attrs.atime),
		rights: rights(attrs.mode),
		mode: attrs.mode !== undefined ? (attrs.mode & 0o7777).toString(8).padStart(4, '0') : undefined,
		uid: attrs.uid,
		gid: attrs.gid,
		longname,
	};
}

export async function listDirectory(
	sftp: SftpLike,
	path: string,
	options: ListOptions = {},
): Promise<ListedEntry[]> {
	const matcher = options.pattern ? globToRegExp(options.pattern) : undefined;
	const maxDepth = options.recursive ? Math.max(1, options.maxDepth ?? 10) : 1;
	const results: ListedEntry[] = [];

	const walk = async (dir: string, depth: number): Promise<void> => {
		const entries = await annotate(sftp.readdir(dir), 'list', { path: dir });
		entries.sort((a, b) => a.filename.localeCompare(b.filename));
		for (const entry of entries) {
			if (entry.filename === '.' || entry.filename === '..') continue;
			if (!options.includeHidden && entry.filename.startsWith('.')) continue;
			const fullPath = joinRemote(dir, entry.filename);
			const item = describeEntry(entry.filename, fullPath, entry.attrs, entry.longname);
			const matches = !matcher || matcher.test(entry.filename);
			const typeOk = !options.onlyFiles || item.type === 'file';
			if (matches && typeOk) results.push(item);
			if (item.type === 'directory' && depth < maxDepth) {
				await walk(fullPath, depth + 1);
			}
		}
	};

	await walk(path || '.', 1);
	return results;
}

/* ------------------------------------------------------------------ Stat */

export interface StatResult extends ListedEntry {
	exists: boolean;
	/** Which request produced the attributes */
	method?: 'lstat' | 'stat' | 'listing';
	/** Result of every method tried, useful to diagnose servers */
	methods: Array<{
		method: 'lstat' | 'stat' | 'listing';
		ok: boolean;
		size?: number;
		error?: string;
	}>;
	symlinkTarget?: ListedEntry;
}

/**
 * Stat a path trying every method (lstat, stat, parent listing) and report which
 * ones work. A diagnostic tool: on "odd" servers each one may behave differently.
 */
export async function statPath(sftp: SftpLike, path: string): Promise<StatResult> {
	const methods: StatResult['methods'] = [];
	const name = basename(path);
	let attrs: FileAttributes | undefined;
	let method: StatResult['method'];
	let longname: string | undefined;
	let notFound = 0;

	try {
		const a = await sftp.lstat(path);
		methods.push({ method: 'lstat', ok: true, size: a.size });
		attrs = a;
		method = 'lstat';
	} catch (error) {
		if (isNoSuchFile(error)) notFound++;
		methods.push({ method: 'lstat', ok: false, error: errorMessage(error) });
	}

	let statAttrs: FileAttributes | undefined;
	try {
		statAttrs = await sftp.stat(path);
		methods.push({ method: 'stat', ok: true, size: statAttrs.size });
		if (!attrs) {
			attrs = statAttrs;
			method = 'stat';
		}
	} catch (error) {
		if (isNoSuchFile(error)) notFound++;
		methods.push({ method: 'stat', ok: false, error: errorMessage(error) });
	}

	try {
		const entries = await sftp.readdir(dirname(path));
		const entry = entries.find((e) => e.filename === name);
		if (entry) {
			methods.push({ method: 'listing', ok: true, size: entry.attrs.size });
			longname = entry.longname;
			if (!attrs) {
				attrs = entry.attrs;
				method = 'listing';
			}
		} else {
			notFound++;
			methods.push({
				method: 'listing',
				ok: false,
				error: 'not found in parent directory listing',
			});
		}
	} catch (error) {
		methods.push({ method: 'listing', ok: false, error: errorMessage(error) });
	}

	if (!attrs) {
		return {
			...describeEntry(name, path, {}),
			type: 'unknown',
			exists: false,
			methods,
			// If nothing said "no such file", existence is really unknown.
			...(notFound === 0 ? { existsUnknown: true } : {}),
		} as StatResult;
	}

	const result: StatResult = {
		...describeEntry(name, path, attrs, longname),
		exists: true,
		method,
		methods,
	};
	if (result.type === 'symlink' && statAttrs) {
		result.symlinkTarget = describeEntry(name, path, statAttrs);
	}
	return result;
}

/* ---------------------------------------------------------------- Delete */

export interface DeleteOptions {
	/** Remove a directory (must be empty unless `recursive`) */
	directory?: boolean;
	recursive?: boolean;
}

export async function deleteRemote(
	sftp: SftpLike,
	path: string,
	options: DeleteOptions = {},
): Promise<{ deleted: string[] }> {
	const deleted: string[] = [];
	if (!options.directory) {
		await annotate(sftp.unlink(path), 'delete', { path });
		deleted.push(path);
		return { deleted };
	}
	const removeDir = async (dir: string): Promise<void> => {
		if (options.recursive) {
			const entries = await annotate(sftp.readdir(dir), 'list', { path: dir });
			for (const entry of entries) {
				if (entry.filename === '.' || entry.filename === '..') continue;
				const child = joinRemote(dir, entry.filename);
				if (isDirectory(entry.attrs.mode) || entry.longname?.startsWith('d'))
					await removeDir(child);
				else {
					await annotate(sftp.unlink(child), 'delete', { path: child });
					deleted.push(child);
				}
			}
		}
		await annotate(sftp.rmdir(dir), 'delete', { path: dir });
		deleted.push(dir);
	};
	await removeDir(path);
	return { deleted };
}

/* ----------------------------------------------------------------- Mkdir */

/** mkdir -p. Existing directories are fine. */
export async function ensureDirectory(sftp: SftpLike, path: string, log?: DebugLog): Promise<void> {
	if (!path || path === '.' || path === '/') return;
	const exists = await sftp.stat(path).then(
		(attrs) => attrs,
		() => undefined,
	);
	if (exists) {
		if (isDirectory(exists.mode) || exists.mode === undefined) return;
		throw new SftpPlusError(`${path} exists and is not a directory`, { step: 'mkdir', path });
	}
	await ensureDirectory(sftp, dirname(path), log);
	await sftp.mkdir(path).catch(async (error: unknown) => {
		// Created concurrently, or the server does not let us stat it: re-check.
		const again = await sftp.stat(path).then(
			() => true,
			() => false,
		);
		if (!again) return Promise.reject(annotateError(error, 'mkdir', path));
		log?.add('MKDIR', path, 'already exists');
		return undefined;
	});
}

function annotateError(error: unknown, step: 'mkdir', path: string): Promise<never> {
	return annotate(Promise.reject(error), step, { path });
}

/* ---------------------------------------------------------------- Rename */

export interface RenameOptions {
	overwrite?: boolean;
	createDirectories?: boolean;
}

/**
 * Rename/move. With `overwrite`, prefers posix-rename@openssh.com (atomic
 * replace); otherwise deletes the target first, since plain SFTP v3 RENAME fails
 * when the target exists.
 */
export async function renameRemote(
	sftp: SftpLike,
	from: string,
	to: string,
	options: RenameOptions = {},
	log?: DebugLog,
): Promise<{ from: string; to: string; method: 'rename' | 'posix-rename' }> {
	if (options.createDirectories) await ensureDirectory(sftp, dirname(to), log);
	if (options.overwrite) {
		const posixOk = await sftp.posixRename(from, to).then(
			() => true,
			(error: unknown) => {
				log?.add('RENAME', 'posix-rename unavailable or failed', errorMessage(error));
				return false;
			},
		);
		if (posixOk) return { from, to, method: 'posix-rename' };
		await sftp.unlink(to).catch((error: unknown) => {
			if (!isNoSuchFile(error))
				log?.add('RENAME', `could not remove existing ${to}`, errorMessage(error));
		});
	}
	await annotate(sftp.rename(from, to), 'rename', { path: `${from} -> ${to}` });
	return { from, to, method: 'rename' };
}

/* ---------------------------------------------------------------- Upload */

export interface UploadOptions {
	createDirectories?: boolean;
	/** Upload to `<path><tempSuffix>` and rename at the end (atomic for readers) */
	atomic?: boolean;
	tempSuffix?: string;
	overwrite?: boolean;
	/** Octal permissions, e.g. 0o644 */
	mode?: number;
	chunkSize?: number;
}

export async function uploadFile(
	sftp: SftpLike,
	path: string,
	content: Buffer | Readable,
	options: UploadOptions = {},
	log?: DebugLog,
): Promise<{ path: string; size: number; tempPath?: string }> {
	if (options.createDirectories) await ensureDirectory(sftp, dirname(path), log);
	const tempPath = options.atomic ? `${path}${options.tempSuffix || '.part'}` : undefined;
	const target = tempPath ?? path;
	const chunkSize = Math.max(1024, options.chunkSize ?? 32 * 1024);

	if (!options.overwrite && options.overwrite !== undefined) {
		const exists = await sftp.lstat(path).then(
			() => true,
			() => false,
		);
		if (exists) {
			throw new SftpPlusError(`${path} already exists and overwrite is disabled`, {
				step: 'write',
				path,
			});
		}
	}

	const handle = await annotate(sftp.open(target, 'w', options.mode), 'open', { path: target });
	let position = 0;
	let writeError: unknown;
	try {
		const writeChunk = async (chunk: Buffer) => {
			for (let off = 0; off < chunk.length; off += chunkSize) {
				const part = chunk.subarray(off, Math.min(off + chunkSize, chunk.length));
				await annotate(sftp.write(handle, part, position), 'write', {
					path: target,
					offset: position,
				});
				position += part.length;
			}
		};
		if (Buffer.isBuffer(content)) {
			await writeChunk(content);
		} else {
			for await (const chunk of content) {
				await writeChunk(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
			}
		}
	} catch (error) {
		writeError = error;
	}
	const closeError = await sftp.close(handle).then(
		() => undefined,
		(error: unknown) => error,
	);
	if (writeError !== undefined) {
		if (tempPath)
			await sftp.unlink(tempPath).catch(() => log?.add('UPLOAD', `could not remove ${tempPath}`));
		return Promise.reject(writeError);
	}
	if (closeError !== undefined)
		return annotate(Promise.reject(closeError), 'close', { path: target });

	if (options.mode !== undefined) {
		// OPEN attrs are only honoured on create; enforce explicitly.
		await sftp
			.chmod(target, options.mode)
			.catch((error: unknown) => log?.add('SETSTAT', target, `ignored: ${errorMessage(error)}`));
	}
	if (tempPath) {
		await renameRemote(sftp, tempPath, path, { overwrite: options.overwrite !== false }, log);
	}
	return { path, size: position, tempPath };
}

/** Parse octal permissions such as "0644" or "755". Empty means "server default". */
export function parseMode(value: unknown): number | undefined {
	if (value === undefined || value === null || value === '') return undefined;
	const text = String(value).trim();
	if (!/^0?[0-7]{3,4}$/.test(text)) {
		throw new SftpPlusError(`Invalid permissions "${text}", use octal like 0644`, {
			step: 'chmod',
		});
	}
	return parseInt(text, 8);
}
