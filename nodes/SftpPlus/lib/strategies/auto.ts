import type { DebugLog } from '../debug-log';
import { resolveSizeByPath } from '../size-resolver';
import type { ByteSink, DownloadOptions, DownloadResult, SftpLike } from '../types';
import { exactSizeDownload } from './exact-size';

/**
 * `auto`: get the size by path (lstat → stat → listing) and use exactSize.
 * If no path-based size is available, OPEN and try FSTAT; if that fails too,
 * keep reading the same handle until EOF (stream), without re-opening.
 *
 * `exactSize` (explicit) uses the same pipeline but fails instead of falling back.
 */
export async function sizeAwareDownload(
	sftp: SftpLike,
	path: string,
	sink: ByteSink,
	options: DownloadOptions,
	mode: 'auto' | 'exactSize',
	log?: DebugLog,
): Promise<DownloadResult> {
	const source = options.sizeSource;
	const warnings: string[] = [];
	let knownSize: number | undefined;
	let knownSource: 'lstat' | 'stat' | 'listing' | undefined;

	if (source !== 'fstat') {
		const { resolved, attempts } = await resolveSizeByPath(sftp, path, source, log);
		if (resolved && resolved.source !== 'fstat') {
			knownSize = resolved.size;
			knownSource = resolved.source;
		}
		if (!resolved) {
			for (const attempt of attempts)
				warnings.push(`size: ${attempt.source} failed: ${attempt.error}`);
		}
	}

	const result = await exactSizeDownload(
		sftp,
		path,
		sink,
		options,
		{
			knownSize,
			knownSource,
			allowFstat: source === 'auto' || source === 'fstat',
			noSizeFallback: mode === 'auto' ? 'stream' : 'error',
		},
		log,
	);
	result.warnings.unshift(...warnings);
	return result;
}
