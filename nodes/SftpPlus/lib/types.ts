/**
 * Shared types for the SFTP Plus library.
 *
 * Everything in `lib/` is independent from n8n so it can be unit-tested against
 * an in-process SFTP server (see `test/mock-server`).
 */

/** Subset of SFTP file attributes we care about. */
export interface FileAttributes {
	size?: number;
	mode?: number;
	uid?: number;
	gid?: number;
	/** Seconds since epoch */
	atime?: number;
	/** Seconds since epoch */
	mtime?: number;
}

export interface DirectoryEntry {
	filename: string;
	longname: string;
	attrs: FileAttributes;
}

/**
 * Minimal promise-based view of an SFTP session. Strategies only depend on this
 * interface, so they can be exercised without a network (or with a fake).
 */
export interface SftpLike {
	open(path: string, flags: string, mode?: number): Promise<Buffer>;
	/**
	 * Read up to `length` bytes at `position` into a fresh buffer.
	 * Resolves with the bytes actually read; an empty buffer means EOF.
	 */
	read(handle: Buffer, length: number, position: number): Promise<Buffer>;
	write(handle: Buffer, data: Buffer, position: number): Promise<void>;
	close(handle: Buffer): Promise<void>;
	lstat(path: string): Promise<FileAttributes>;
	stat(path: string): Promise<FileAttributes>;
	fstat(handle: Buffer): Promise<FileAttributes>;
	readdir(path: string): Promise<DirectoryEntry[]>;
	realpath(path: string): Promise<string>;
	unlink(path: string): Promise<void>;
	rmdir(path: string): Promise<void>;
	mkdir(path: string, mode?: number): Promise<void>;
	rename(from: string, to: string): Promise<void>;
	/** posix-rename@openssh.com; rejects if the server does not support it */
	posixRename(from: string, to: string): Promise<void>;
	chmod(path: string, mode: number): Promise<void>;
}

export type ReadStrategy = 'auto' | 'stream' | 'parallel' | 'exactSize';
export type SizeSource = 'auto' | 'lstat' | 'stat' | 'listing' | 'fstat';
export type SizeMismatchPolicy = 'error' | 'warn';

/** Where a file's bytes are written as they arrive, in order. */
export interface ByteSink {
	write(chunk: Buffer): Promise<void>;
}

export interface DownloadOptions {
	readStrategy: ReadStrategy;
	sizeSource: SizeSource;
	/** Bytes per READ request */
	chunkSize: number;
	/** READ requests in flight (exactSize / parallel) */
	concurrency: number;
	verifySize: boolean;
	onSizeMismatch: SizeMismatchPolicy;
	ignoreErrorsAfterComplete: boolean;
}

export interface DownloadResult {
	/** Bytes delivered to the sink */
	size: number;
	/** Size known before/while reading, if any */
	expectedSize?: number;
	complete: boolean;
	strategyUsed: Exclude<ReadStrategy, 'auto'>;
	sizeSourceUsed?: Exclude<SizeSource, 'auto'>;
	warnings: string[];
}
