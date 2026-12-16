import type { DebugLog } from '../debug-log';
import { SftpPlusError, errorMessage } from '../errors';
import type { ByteSink, DownloadOptions, DownloadResult, SftpLike, SizeSource } from '../types';
import { annotate, closeAfterDownload, closeQuietly, incompleteError } from './common';
import { streamFromHandle } from './stream';

export interface ExactSizeInput {
	/** Size obtained from the path before opening (lstat / stat / listing). */
	knownSize?: number;
	knownSource?: Exclude<SizeSource, 'auto' | 'fstat'>;
	/** Try FSTAT on the handle when no size is known. */
	allowFstat: boolean;
	/**
	 * What to do when no size can be obtained at all (not even via FSTAT):
	 * `error` for the explicit exactSize strategy, `stream` for auto (keeps reading
	 * on the *same* handle until EOF, without re-opening a file the server may
	 * already have deleted).
	 */
	noSizeFallback: 'error' | 'stream';
}

interface ChunkResult {
	data: Buffer;
	/** The server answered EOF before the chunk was filled */
	eof: boolean;
}

/**
 * Read `[offset, offset + length)` completely, re-requesting the remainder when the
 * server returns fewer bytes than asked (valid in SFTP). Never reads past the range.
 */
async function readRange(
	sftp: SftpLike,
	handle: Buffer,
	path: string,
	offset: number,
	length: number,
): Promise<ChunkResult> {
	const parts: Buffer[] = [];
	let position = offset;
	let remaining = length;
	while (remaining > 0) {
		const data = await annotate(sftp.read(handle, remaining, position), 'read', {
			path,
			offset: position,
		});
		if (data.length === 0) {
			return { data: Buffer.concat(parts), eof: true };
		}
		// Defensive: ssh2 already rejects responses longer than requested.
		const usable = data.length > remaining ? data.subarray(0, remaining) : data;
		parts.push(usable);
		position += usable.length;
		remaining -= usable.length;
	}
	return { data: parts.length === 1 ? parts[0] : Buffer.concat(parts), eof: false };
}

/**
 * "Exact size" download (WinSCP-like).
 *
 * 1. The size is known *before* OPEN (from the path), or taken from FSTAT.
 * 2. OPEN once.
 * 3. READ exactly `size` bytes: the last request asks for `size - pos`; no READ is
 *    ever issued at an offset >= size, so the server is never asked for EOF.
 * 4. CLOSE; a CLOSE error after all bytes arrived is only a warning.
 *
 * With `concurrency > 1`, up to N READs are in flight, all inside `[0, size)`,
 * and chunks are written to the sink strictly in order.
 */
export async function exactSizeDownload(
	sftp: SftpLike,
	path: string,
	sink: ByteSink,
	options: DownloadOptions,
	input: ExactSizeInput,
	log?: DebugLog,
): Promise<DownloadResult> {
	const warnings: string[] = [];
	const handle = await annotate(sftp.open(path, 'r'), 'open', { path });

	let size = input.knownSize;
	let sizeSourceUsed: DownloadResult['sizeSourceUsed'] = input.knownSource;

	if (size === undefined && input.allowFstat) {
		await sftp.fstat(handle).then(
			(attrs) => {
				if (typeof attrs.size === 'number') {
					size = attrs.size;
					sizeSourceUsed = 'fstat';
				} else {
					warnings.push('size: FSTAT did not report a size');
				}
			},
			(error: unknown) => {
				warnings.push(`size: FSTAT failed: ${errorMessage(error)}`);
			},
		);
	}

	if (size === undefined) {
		if (input.noSizeFallback === 'stream') {
			log?.add('STRATEGY', 'no size available', 'falling back to stream on the same handle');
			warnings.push('size unknown: fell back to reading until EOF on the same handle');
			const streamed = await streamFromHandle(sftp, handle, path, sink, options, warnings, log);
			return {
				size: streamed.size,
				complete: streamed.complete,
				strategyUsed: 'stream',
				warnings,
			};
		}
		await closeQuietly(sftp, handle, log);
		throw new SftpPlusError(`Could not determine the size of ${path}`, {
			step: 'size',
			path,
			suggestion:
				'Try another sizeSource (listing is the most compatible), or readStrategy=auto to fall back to reading until EOF.',
		});
	}

	const expectedSize = size;
	const chunkSize = Math.max(1, Math.floor(options.chunkSize));
	const concurrency = Math.max(1, Math.floor(options.concurrency));
	log?.add(
		'STRATEGY',
		'exactSize',
		`size=${expectedSize} chunk=${chunkSize} concurrency=${concurrency}`,
	);

	let received = 0;
	let nextOffset = 0;
	let earlyEof = false;
	let readError: unknown;
	const queue: Array<Promise<ChunkResult>> = [];

	const enqueue = () => {
		const length = Math.min(chunkSize, expectedSize - nextOffset);
		const task = readRange(sftp, handle, path, nextOffset, length);
		// Avoid unhandled rejections for chunks still in flight when we abort;
		// the error is observed when (if) the chunk is awaited below.
		task.catch(() => undefined);
		queue.push(task);
		nextOffset += length;
	};

	// Zero-byte files: no READ at all.
	while (queue.length < concurrency && nextOffset < expectedSize) enqueue();

	while (queue.length > 0) {
		const task = queue.shift() as Promise<ChunkResult>;
		let chunk: ChunkResult;
		try {
			chunk = await task;
		} catch (error) {
			readError = error;
			break;
		}
		if (chunk.data.length > 0) {
			await sink.write(chunk.data);
			received += chunk.data.length;
		}
		if (chunk.eof) {
			earlyEof = true;
			break;
		}
		if (nextOffset < expectedSize) enqueue();
	}

	// Let any READs still in flight settle before CLOSE.
	if (queue.length > 0) await Promise.allSettled(queue);

	const complete = received === expectedSize && readError === undefined && !earlyEof;
	await closeAfterDownload(sftp, handle, path, complete, options, warnings);

	if (readError !== undefined) {
		throw incompleteError(path, received, expectedSize, readError);
	}

	if (!complete) {
		const message = `Incomplete download: received ${received} of ${expectedSize} bytes (server returned EOF early)`;
		if (options.verifySize && options.onSizeMismatch === 'error') {
			throw incompleteError(path, received, expectedSize);
		}
		warnings.push(message);
	}

	return {
		size: received,
		expectedSize,
		complete,
		strategyUsed: 'exactSize',
		sizeSourceUsed,
		warnings,
	};
}
