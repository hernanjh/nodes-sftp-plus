import type { DebugLog } from '../debug-log';
import { SftpPlusError } from '../errors';
import type { ByteSink, DownloadOptions, DownloadResult, SftpLike } from '../types';
import { annotate, closeAfterDownload, closeQuietly, describeError } from './common';

/**
 * Read sequentially from an already open handle until the server answers EOF.
 *
 * This is what the native n8n node (ssh2 createReadStream) does. It never knows
 * the size up front, so "complete" means "EOF received".
 */
export async function streamFromHandle(
	sftp: SftpLike,
	handle: Buffer,
	path: string,
	sink: ByteSink,
	options: DownloadOptions,
	warnings: string[],
	log?: DebugLog,
): Promise<{ size: number; complete: boolean }> {
	let position = 0;
	for (;;) {
		let data: Buffer;
		try {
			data = await annotate(sftp.read(handle, options.chunkSize, position), 'read', {
				path,
				offset: position,
			});
		} catch (error) {
			await closeQuietly(sftp, handle, log);
			const err = error as SftpPlusError;
			if (position > 0) {
				warnings.push(`read@${position}: ${describeError(err)} after ${position} bytes`);
			}
			return Promise.reject(err);
		}
		if (data.length === 0) break; // EOF
		await sink.write(data);
		position += data.length;
	}
	await closeAfterDownload(sftp, handle, path, true, options, warnings);
	return { size: position, complete: true };
}

export async function streamDownload(
	sftp: SftpLike,
	path: string,
	sink: ByteSink,
	options: DownloadOptions,
	log?: DebugLog,
): Promise<DownloadResult> {
	const warnings: string[] = [];
	const handle = await annotate(sftp.open(path, 'r'), 'open', { path });
	const { size, complete } = await streamFromHandle(
		sftp,
		handle,
		path,
		sink,
		options,
		warnings,
		log,
	);
	return { size, complete, strategyUsed: 'stream', warnings };
}
