import type { DebugLog } from './debug-log';
import { errorMessage } from './errors';
import { basename, dirname, isSymlink } from './sftp-promises';
import type { SftpLike, SizeSource } from './types';

export type PathSizeSource = 'lstat' | 'stat' | 'listing';

export interface ResolvedSize {
	size: number;
	source: Exclude<SizeSource, 'auto'>;
}

export interface SizeAttempt {
	source: Exclude<SizeSource, 'auto'>;
	error: string;
}

/**
 * Get a file's size from its *path*, before opening it (what WinSCP does).
 *
 * `auto` order: lstat → (if symlink) stat → stat → parent directory listing.
 * `fstat` is not handled here because it needs an open handle; callers fall
 * back to it after OPEN (see exact-size strategy).
 *
 * Never throws: returns `undefined` plus the list of failed attempts.
 */
export async function resolveSizeByPath(
	sftp: SftpLike,
	path: string,
	source: SizeSource,
	log?: DebugLog,
): Promise<{ resolved?: ResolvedSize; attempts: SizeAttempt[] }> {
	const attempts: SizeAttempt[] = [];

	const tryLstat = async (): Promise<ResolvedSize | undefined> => {
		try {
			const attrs = await sftp.lstat(path);
			if (isSymlink(attrs.mode)) {
				// The link itself has a size, but we need the target's: follow it.
				log?.add('SIZE', 'lstat returned a symlink, following with stat');
				return await tryStat();
			}
			if (typeof attrs.size === 'number') return { size: attrs.size, source: 'lstat' };
			attempts.push({ source: 'lstat', error: 'size not reported' });
		} catch (error) {
			attempts.push({ source: 'lstat', error: errorMessage(error) });
		}
		return undefined;
	};

	const tryStat = async (): Promise<ResolvedSize | undefined> => {
		try {
			const attrs = await sftp.stat(path);
			if (typeof attrs.size === 'number') return { size: attrs.size, source: 'stat' };
			attempts.push({ source: 'stat', error: 'size not reported' });
		} catch (error) {
			attempts.push({ source: 'stat', error: errorMessage(error) });
		}
		return undefined;
	};

	const tryListing = async (): Promise<ResolvedSize | undefined> => {
		const dir = dirname(path);
		const name = basename(path);
		try {
			const entries = await sftp.readdir(dir);
			const entry = entries.find((e) => e.filename === name);
			if (!entry) {
				attempts.push({ source: 'listing', error: `"${name}" not found in ${dir}` });
				return undefined;
			}
			if (typeof entry.attrs.size === 'number')
				return { size: entry.attrs.size, source: 'listing' };
			attempts.push({ source: 'listing', error: 'size not reported in listing' });
		} catch (error) {
			attempts.push({ source: 'listing', error: errorMessage(error) });
		}
		return undefined;
	};

	let resolved: ResolvedSize | undefined;
	switch (source) {
		case 'lstat':
			resolved = await tryLstat();
			break;
		case 'stat':
			resolved = await tryStat();
			break;
		case 'listing':
			resolved = await tryListing();
			break;
		case 'fstat':
			resolved = undefined; // resolved after OPEN
			break;
		case 'auto':
		default: {
			const triedStat = attempts.length;
			resolved = await tryLstat();
			// tryLstat may already have tried stat (symlink case); don't repeat it.
			const statTried = attempts.slice(triedStat).some((a) => a.source === 'stat');
			if (!resolved && !statTried) resolved = await tryStat();
			if (!resolved) resolved = await tryListing();
		}
	}

	if (resolved) log?.add('SIZE', `${resolved.size} bytes`, `from ${resolved.source}`);
	for (const attempt of attempts) log?.add('SIZE', `${attempt.source} unavailable`, attempt.error);
	return { resolved, attempts };
}
