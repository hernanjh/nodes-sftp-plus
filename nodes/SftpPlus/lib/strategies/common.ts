import type { DebugLog } from '../debug-log';
import { SftpPlusError, errorMessage, statusName, errorCode, toSftpError } from '../errors';
import type { SftpStep } from '../errors';
import type { DownloadOptions, SftpLike } from '../types';

/** Reject with an SftpPlusError annotated with the step, without `throw` in a catch. */
export function annotate<T>(
	promise: Promise<T>,
	step: SftpStep,
	context: { path?: string; offset?: number } = {},
): Promise<T> {
	return promise.catch((error: unknown) => Promise.reject(toSftpError(error, step, context)));
}

export function describeError(error: unknown): string {
	const name = statusName(errorCode(error));
	return name ? `${errorMessage(error)} [${name}]` : errorMessage(error);
}

/**
 * CLOSE the handle after a download.
 *
 * When every expected byte was already received, a failing CLOSE (typically
 * NO_SUCH_FILE because the server deleted the file) does not invalidate the
 * data: with `ignoreErrorsAfterComplete` it becomes a warning.
 */
export async function closeAfterDownload(
	sftp: SftpLike,
	handle: Buffer,
	path: string,
	complete: boolean,
	options: Pick<DownloadOptions, 'ignoreErrorsAfterComplete'>,
	warnings: string[],
): Promise<void> {
	let closeError: unknown;
	await sftp.close(handle).catch((error: unknown) => {
		closeError = error;
	});
	if (closeError === undefined) return;
	if (complete && options.ignoreErrorsAfterComplete) {
		warnings.push(`close: ${describeError(closeError)} (ignored, download complete)`);
		return;
	}
	if (!complete) {
		// The download already failed for another reason; keep that as the main error.
		warnings.push(`close: ${describeError(closeError)}`);
		return;
	}
	throw toSftpError(closeError, 'close', { path });
}

/** Best-effort CLOSE when aborting; errors only go to the debug log. */
export async function closeQuietly(sftp: SftpLike, handle: Buffer, log?: DebugLog): Promise<void> {
	await sftp.close(handle).catch((error: unknown) => {
		log?.add('CLOSE', 'while aborting', `ignored: ${describeError(error)}`);
	});
}

export function incompleteError(
	path: string,
	received: number,
	expected: number,
	cause?: unknown,
): SftpPlusError {
	const reason = cause
		? ` (${cause instanceof SftpPlusError ? cause.message : describeError(cause)})`
		: '';
	return new SftpPlusError(
		`Incomplete download: received ${received} of ${expected} bytes${reason}`,
		{
			step: cause instanceof SftpPlusError ? cause.step : 'verify',
			code: cause instanceof SftpPlusError ? cause.code : errorCode(cause),
			path,
			offset: cause instanceof SftpPlusError ? cause.offset : received,
			suggestion:
				cause instanceof SftpPlusError && cause.suggestion
					? cause.suggestion
					: 'The server stopped sending data before the expected size. Check the connection; if the server deletes files on download, the file may already be gone.',
			cause,
		},
	);
}
