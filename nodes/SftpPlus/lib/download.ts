import { promises as fs } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import type { SftpConnection } from './connection';
import { isNoSuchFile } from './errors';
import { renameRemote } from './operations';
import { basename } from './sftp-promises';
import { sizeAwareDownload } from './strategies/auto';
import { describeError } from './strategies/common';
import { parallelDownload } from './strategies/parallel';
import { streamDownload } from './strategies/stream';
import type { ByteSink, DownloadOptions, DownloadResult } from './types';

export type AfterDownloadAction = 'none' | 'delete' | 'move';

export interface DownloadRequest extends DownloadOptions {
	afterDownload: AfterDownloadAction;
	/** Target for `move`. Tokens: {name}, {date} (YYYY-MM-DD), {datetime} (YYYYMMDD-HHmmss) */
	moveToPath?: string;
}

export interface DownloadedFile extends DownloadResult {
	path: string;
	fileName: string;
	/** Temporary local file holding the content; remove with `cleanup()` */
	localPath: string;
	durationMs: number;
	movedTo?: string;
	deleted?: boolean;
	cleanup(): Promise<void>;
}

/** Create a temporary directory + file for one download. */
export async function createTempFile(): Promise<{ path: string; cleanup: () => Promise<void> }> {
	const dir = await fs.mkdtemp(join(tmpdir(), 'n8n-sftp-plus-'));
	return {
		path: join(dir, 'download'),
		cleanup: () => fs.rm(dir, { recursive: true, force: true }),
	};
}

/** Sequential writer to a local file. */
async function openFileSink(
	localPath: string,
): Promise<{ sink: ByteSink; close: () => Promise<void> }> {
	const fh = await fs.open(localPath, 'w');
	return {
		sink: {
			write: async (chunk: Buffer) => {
				let offset = 0;
				while (offset < chunk.length) {
					const { bytesWritten } = await fh.write(chunk, offset, chunk.length - offset);
					offset += bytesWritten;
				}
			},
		},
		close: () => fh.close(),
	};
}

function pad(n: number): string {
	return String(n).padStart(2, '0');
}

export function expandPathTokens(template: string, fileName: string, now = new Date()): string {
	const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
	const datetime = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
	let target = template
		.replace(/\{name\}/g, fileName)
		.replace(/\{date\}/g, date)
		.replace(/\{datetime\}/g, datetime);
	if (target.endsWith('/')) target += fileName;
	return target;
}

/**
 * Download one remote file into a temporary local file using the configured strategy.
 * The caller turns `localPath` into n8n binary data and then calls `cleanup()`.
 */
export async function downloadToTempFile(
	conn: SftpConnection,
	path: string,
	request: DownloadRequest,
): Promise<DownloadedFile> {
	const started = Date.now();
	const temp = await createTempFile();
	let result: DownloadResult;
	try {
		if (request.readStrategy === 'parallel') {
			result = await parallelDownload(conn.sftp.raw, path, temp.path, request, conn.log);
		} else {
			const file = await openFileSink(temp.path);
			try {
				if (request.readStrategy === 'stream') {
					result = await streamDownload(conn.sftp, path, file.sink, request, conn.log);
				} else {
					result = await sizeAwareDownload(
						conn.sftp,
						path,
						file.sink,
						request,
						request.readStrategy === 'exactSize' ? 'exactSize' : 'auto',
						conn.log,
					);
				}
			} finally {
				await file.close();
			}
		}
	} catch (error) {
		await temp.cleanup();
		return Promise.reject(error);
	}

	const fileName = basename(path);
	const downloaded: DownloadedFile = {
		...result,
		path,
		fileName,
		localPath: temp.path,
		durationMs: Date.now() - started,
		cleanup: temp.cleanup,
	};

	// Post-download action, only for complete downloads.
	if (request.afterDownload !== 'none' && result.complete) {
		await runAfterDownload(conn, downloaded, request);
	} else if (request.afterDownload !== 'none') {
		downloaded.warnings.push(
			`afterDownload: skipped ${request.afterDownload} because the download is incomplete`,
		);
	}
	return downloaded;
}

async function runAfterDownload(
	conn: SftpConnection,
	file: DownloadedFile,
	request: DownloadRequest,
): Promise<void> {
	if (request.afterDownload === 'delete') {
		await conn.sftp.unlink(file.path).then(
			() => {
				file.deleted = true;
			},
			(error: unknown) => {
				if (isNoSuchFile(error)) {
					file.warnings.push('afterDownload: file already gone, nothing to delete');
					return;
				}
				return Promise.reject(error);
			},
		);
		return;
	}
	if (request.afterDownload === 'move') {
		const target = expandPathTokens(request.moveToPath ?? '', file.fileName);
		if (!target) {
			file.warnings.push('afterDownload: move skipped, no target path');
			return;
		}
		await renameRemote(
			conn.sftp,
			file.path,
			target,
			{ overwrite: true, createDirectories: true },
			conn.log,
		).then(
			() => {
				file.movedTo = target;
			},
			(error: unknown) => {
				if (isNoSuchFile(error)) {
					file.warnings.push(
						`afterDownload: could not move, file already gone (${describeError(error)})`,
					);
					return;
				}
				return Promise.reject(error);
			},
		);
	}
}
