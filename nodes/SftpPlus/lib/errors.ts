/**
 * Mapping of SFTP status codes to readable errors that say *which step* failed
 * and what to try next.
 */

/** SSH_FX_* status codes (draft-ietf-secsh-filexfer-02, SFTP v3) */
export const SFTP_STATUS = {
	OK: 0,
	EOF: 1,
	NO_SUCH_FILE: 2,
	PERMISSION_DENIED: 3,
	FAILURE: 4,
	BAD_MESSAGE: 5,
	NO_CONNECTION: 6,
	CONNECTION_LOST: 7,
	OP_UNSUPPORTED: 8,
} as const;

const STATUS_NAMES: Record<number, string> = {
	0: 'SSH_FX_OK',
	1: 'SSH_FX_EOF',
	2: 'SSH_FX_NO_SUCH_FILE',
	3: 'SSH_FX_PERMISSION_DENIED',
	4: 'SSH_FX_FAILURE',
	5: 'SSH_FX_BAD_MESSAGE',
	6: 'SSH_FX_NO_CONNECTION',
	7: 'SSH_FX_CONNECTION_LOST',
	8: 'SSH_FX_OP_UNSUPPORTED',
};

/** The step of an operation in which an error happened. */
export type SftpStep =
	| 'connect'
	| 'open'
	| 'size'
	| 'read'
	| 'write'
	| 'close'
	| 'list'
	| 'stat'
	| 'delete'
	| 'rename'
	| 'mkdir'
	| 'chmod'
	| 'verify'
	| 'afterDownload';

export class SftpPlusError extends Error {
	readonly step: SftpStep;
	readonly code?: number | string;
	readonly path?: string;
	readonly offset?: number;
	readonly suggestion?: string;
	readonly cause?: unknown;

	constructor(
		message: string,
		details: {
			step: SftpStep;
			code?: number | string;
			path?: string;
			offset?: number;
			suggestion?: string;
			cause?: unknown;
		},
	) {
		super(message);
		this.name = 'SftpPlusError';
		this.step = details.step;
		this.code = details.code;
		this.path = details.path;
		this.offset = details.offset;
		this.suggestion = details.suggestion;
		this.cause = details.cause;
	}

	/** Machine-friendly description, safe to put in item JSON. */
	toJSON() {
		return {
			message: this.message,
			step: this.step,
			code: this.code,
			codeName: typeof this.code === 'number' ? STATUS_NAMES[this.code] : undefined,
			path: this.path,
			offset: this.offset,
			suggestion: this.suggestion,
		};
	}
}

/** Error-like object as produced by ssh2 (SFTP status errors carry a numeric `code`). */
interface ErrorLike {
	message?: string;
	code?: number | string;
	level?: string;
}

export function errorCode(error: unknown): number | string | undefined {
	return (error as ErrorLike | undefined)?.code;
}

export function errorMessage(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === 'string') return error;
	return String((error as ErrorLike | undefined)?.message ?? error);
}

export function isNoSuchFile(error: unknown): boolean {
	return errorCode(error) === SFTP_STATUS.NO_SUCH_FILE;
}

export function statusName(code: number | string | undefined): string | undefined {
	return typeof code === 'number' ? STATUS_NAMES[code] : code;
}

function suggestionFor(step: SftpStep, error: unknown): string | undefined {
	const code = errorCode(error);
	const message = errorMessage(error);

	if (/Attributes N\/A/i.test(message) || (step === 'size' && code === SFTP_STATUS.FAILURE)) {
		return 'The server rejected a STAT/FSTAT request. Try readStrategy=exactSize with sizeSource=lstat or sizeSource=listing.';
	}
	if (code === SFTP_STATUS.NO_SUCH_FILE && (step === 'read' || step === 'close')) {
		return 'The file disappeared while it was being downloaded; the server probably deletes files on download. Use readStrategy=exactSize (or auto) and keep ignoreErrorsAfterComplete enabled.';
	}
	if (code === SFTP_STATUS.NO_SUCH_FILE && step === 'open') {
		return 'Check the path. If the file was listed a moment ago, the server may have already consumed it (deleted on a previous download attempt).';
	}
	if (code === SFTP_STATUS.PERMISSION_DENIED) {
		return 'Check that the SFTP user has the required permission on this path.';
	}
	if (code === SFTP_STATUS.OP_UNSUPPORTED) {
		return 'The server does not implement this SFTP request. Try a different strategy or size source.';
	}
	if (step === 'connect') {
		if (/handshake|no matching|algorithm/i.test(message)) {
			return 'The server may only support legacy algorithms. Set them under Advanced in the SFTP Plus credential.';
		}
		if (/authentication/i.test(message)) {
			return 'Check username, password / private key and the authentication type in the credential.';
		}
		if (/host key|fingerprint/i.test(message)) {
			return 'The server host key does not match the expected fingerprint configured in the credential.';
		}
		if (/timed out|ETIMEDOUT|ECONNREFUSED|ENOTFOUND/i.test(message)) {
			return 'Check host, port and network/firewall access from the n8n instance.';
		}
	}
	if (/timed out/i.test(message)) {
		return 'The server did not answer in time. Increase the timeout option.';
	}
	return undefined;
}

/**
 * Wrap any error into an SftpPlusError annotated with the step (and offset for reads).
 * Already wrapped errors are returned untouched.
 */
export function toSftpError(
	error: unknown,
	step: SftpStep,
	context: { path?: string; offset?: number } = {},
): SftpPlusError {
	if (error instanceof SftpPlusError) return error;
	const code = errorCode(error);
	const name = statusName(code);
	const where = step === 'read' && context.offset !== undefined ? `read@${context.offset}` : step;
	const pathPart = context.path ? ` ${context.path}` : '';
	const codePart = name ? ` [${name}]` : '';
	return new SftpPlusError(`SFTP ${where} failed${pathPart}: ${errorMessage(error)}${codePart}`, {
		step,
		code,
		path: context.path,
		offset: context.offset,
		suggestion: suggestionFor(step, error),
		cause: error,
	});
}
