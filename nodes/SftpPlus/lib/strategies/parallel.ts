import { promises as fs } from 'fs';
import type { SFTPWrapper } from 'ssh2';

import type { DebugLog } from '../debug-log';
import { toSftpError } from '../errors';
import type { DownloadOptions, DownloadResult } from '../types';

/**
 * ssh2 `fastGet`: OPEN → FSTAT on the handle (falls back to STAT by path) →
 * parallel READs up to the size → CLOSE. Fast on big files, but it depends on
 * FSTAT/STAT working *after* OPEN, which fails on servers that delete on open.
 */
export async function parallelDownload(
	raw: SFTPWrapper,
	path: string,
	localPath: string,
	options: Pick<DownloadOptions, 'chunkSize' | 'concurrency'>,
	log?: DebugLog,
): Promise<DownloadResult> {
	const concurrency = Math.max(1, Math.floor(options.concurrency));
	const chunkSize = Math.max(1, Math.floor(options.chunkSize));
	let expectedSize: number | undefined;
	const started = Date.now();

	await new Promise<void>((resolve, reject) => {
		// ssh2's fastGet never calls back if the connection drops mid-transfer.
		const onClose = () => reject(new Error('Connection lost during fastGet (SFTP channel closed)'));
		raw.once('close', onClose);
		const done = (err?: Error | null) => {
			raw.removeListener('close', onClose);
			if (err) reject(err);
			else resolve();
		};
		raw.fastGet(
			path,
			localPath,
			{
				concurrency,
				chunkSize,
				step: (_total, _nb, fsize) => {
					expectedSize = fsize;
				},
			},
			(err) => done(err),
		);
	}).then(
		() =>
			log?.add(
				'FASTGET',
				`${path} concurrency=${concurrency} chunk=${chunkSize}`,
				'ok',
				Date.now() - started,
			),
		(error: unknown) => {
			log?.add(
				'FASTGET',
				`${path} concurrency=${concurrency} chunk=${chunkSize}`,
				`error: ${(error as Error).message}`,
				Date.now() - started,
			);
			return Promise.reject(toSftpError(error, 'read', { path }));
		},
	);

	const { size } = await fs.stat(localPath);
	return {
		size,
		// fastGet only reports the size through its progress callback (not for empty files)
		expectedSize: expectedSize ?? size,
		complete: expectedSize === undefined ? true : size === expectedSize,
		strategyUsed: 'parallel',
		sizeSourceUsed: 'fstat',
		warnings: [],
	};
}
