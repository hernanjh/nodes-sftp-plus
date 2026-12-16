/**
 * High-level SFTP protocol trace (OPEN / READ / CLOSE / STAT ... with timings).
 *
 * We instrument our own calls instead of dumping ssh2's raw debug output, so the
 * log never contains packet payloads, keys or passwords.
 */

export interface DebugEntry {
	/** Milliseconds since the log was created */
	t: number;
	op: string;
	detail?: string;
	result?: string;
	ms?: number;
}

export class DebugLog {
	private readonly started = Date.now();
	private readonly entries: DebugEntry[] = [];
	private readonly maxEntries: number;

	constructor(
		public enabled: boolean,
		maxEntries = 2000,
	) {
		this.maxEntries = maxEntries;
	}

	/** Position to slice from later, to get only one item's entries. */
	mark(): number {
		return this.entries.length;
	}

	since(mark: number): DebugEntry[] {
		return this.entries.slice(mark);
	}

	add(op: string, detail?: string, result?: string, ms?: number): void {
		if (!this.enabled) return;
		if (this.entries.length >= this.maxEntries) {
			if (this.entries.length === this.maxEntries) {
				this.entries.push({
					t: Date.now() - this.started,
					op: 'TRUNCATED',
					detail: 'log limit reached',
				});
			}
			return;
		}
		this.entries.push({
			t: Date.now() - this.started,
			op,
			detail: redact(detail),
			result: redact(result),
			ms,
		});
	}

	/** Time an async call and record its outcome. */
	async trace<T>(
		op: string,
		detail: string,
		fn: () => Promise<T>,
		describe?: (value: T) => string,
	): Promise<T> {
		if (!this.enabled) return await fn();
		const start = Date.now();
		return await fn().then(
			(value) => {
				this.add(op, detail, describe ? describe(value) : 'ok', Date.now() - start);
				return value;
			},
			(error: unknown) => {
				const err = error as { message?: string; code?: unknown };
				const code = err?.code !== undefined ? ` (code ${String(err.code)})` : '';
				this.add(op, detail, `error: ${err?.message ?? String(error)}${code}`, Date.now() - start);
				return Promise.reject(error);
			},
		);
	}

	toJSON(): DebugEntry[] {
		return [...this.entries];
	}
}

const SECRET_PATTERNS: RegExp[] = [
	/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
	/(password|passphrase|privateKey|secret)\s*[=:]\s*\S+/gi,
];

/** Best-effort redaction for anything that might slip into a message. */
export function redact(text: string | undefined): string | undefined {
	if (text === undefined) return undefined;
	let out = text;
	for (const pattern of SECRET_PATTERNS) {
		out = out.replace(pattern, (match) => {
			const idx = match.search(/[=:]/);
			return idx > 0 && !match.startsWith('-----')
				? `${match.slice(0, idx + 1)} [REDACTED]`
				: '[REDACTED]';
		});
	}
	return out;
}
