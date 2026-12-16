import { describe, expect, it } from 'vitest';

import type { MockBehaviour } from './mock-server/server';
import { downloadRequest, randomContent, runScenario, sha256 } from './helpers';
import type { ScenarioOutcome } from './helpers';
import type { ReadStrategy } from '../nodes/SftpPlus/lib/types';

const SIZE = 200 * 1024 + 123; // several chunks + a partial last one
const content = randomContent(SIZE);
const ALL: ReadStrategy[] = ['stream', 'parallel', 'exactSize', 'auto'];

function expectIntact(outcome: ScenarioOutcome, data: Buffer = content) {
	if (!outcome.ok) throw outcome.error;
	expect(outcome.content?.length).toBe(data.length);
	expect(sha256(outcome.content as Buffer)).toBe(sha256(data));
	expect(outcome.file?.complete).toBe(true);
}

function readsBeyondSize(outcome: ScenarioOutcome) {
	return outcome.server.stats.reads.filter((r) => r.beyondSize).length;
}

describe('normal server', () => {
	it.each(ALL)('%s downloads the file intact', async (strategy) => {
		const outcome = await runScenario({}, content, downloadRequest(strategy));
		expectIntact(outcome);
	});

	it('exactSize never issues a READ at offset >= size', async () => {
		const outcome = await runScenario({}, content, downloadRequest('exactSize'));
		expectIntact(outcome);
		expect(readsBeyondSize(outcome)).toBe(0);
		expect(outcome.file?.sizeSourceUsed).toBe('lstat');
	});

	it('stream asks for EOF (one READ beyond the size), like the native node', async () => {
		const outcome = await runScenario({}, content, downloadRequest('stream'));
		expectIntact(outcome);
		expect(readsBeyondSize(outcome)).toBe(1);
	});
});

describe('deleteOnOpen + fstatUnsupported (the real-world case)', () => {
	const behaviour: MockBehaviour = { deleteOnOpen: true, fstatUnsupported: true };

	it('stream fails (reproduces the native node bug) and the file is gone', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('stream'));
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.message).toMatch(/No such file/i);
		expect(outcome.error?.step).toBe('read');
		expect(outcome.server.fs.exists('/outbox/report.csv')).toBe(false);
	});

	it('parallel (fastGet) fails like the native node with concurrent reads', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('parallel'));
		expect(outcome.ok).toBe(false);
		expect(outcome.server.fs.exists('/outbox/report.csv')).toBe(false);
	});

	it.each(['exactSize', 'auto'] as ReadStrategy[])(
		'%s downloads the file intact',
		async (strategy) => {
			const outcome = await runScenario(behaviour, content, downloadRequest(strategy));
			expectIntact(outcome);
			expect(readsBeyondSize(outcome)).toBe(0);
			expect(outcome.file?.strategyUsed).toBe('exactSize');
			expect(outcome.server.stats.opens['/outbox/report.csv']).toBe(1);
		},
	);

	it('exactSize with concurrency 4 also works (all READs inside [0, size))', async () => {
		const outcome = await runScenario(
			behaviour,
			content,
			downloadRequest('exactSize', { concurrency: 4 }),
		);
		expectIntact(outcome);
		expect(readsBeyondSize(outcome)).toBe(0);
	});

	it('exactSize with sizeSource=fstat fails with a clear size error', async () => {
		const outcome = await runScenario(
			behaviour,
			content,
			downloadRequest('exactSize', { sizeSource: 'fstat' }),
		);
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.step).toBe('size');
		expect(outcome.error?.suggestion).toMatch(/sizeSource/);
	});
});

describe('deleteOnEof', () => {
	const behaviour: MockBehaviour = { deleteOnEof: true };

	it('stream fails: the extra READ looking for EOF gets NO_SUCH_FILE', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('stream'));
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.message).toMatch(/No such file/i);
	});

	it('parallel reads exactly up to the size, so it succeeds', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('parallel'));
		expectIntact(outcome);
	});

	it.each(['exactSize', 'auto'] as ReadStrategy[])(
		'%s downloads the file intact',
		async (strategy) => {
			const outcome = await runScenario(behaviour, content, downloadRequest(strategy));
			expectIntact(outcome);
			expect(readsBeyondSize(outcome)).toBe(0);
		},
	);
});

describe('deleteOnClose + closeFails', () => {
	const behaviour: MockBehaviour = { deleteOnClose: true, closeFails: true };

	it.each(['stream', 'exactSize', 'auto'] as ReadStrategy[])(
		'%s succeeds with ignoreErrorsAfterComplete and reports a warning',
		async (strategy) => {
			const outcome = await runScenario(behaviour, content, downloadRequest(strategy));
			expectIntact(outcome);
			expect(outcome.file?.warnings.join('\n')).toMatch(/close: .*ignored, download complete/);
			expect(outcome.server.fs.exists('/outbox/report.csv')).toBe(false);
		},
	);

	it('parallel (fastGet) fails because CLOSE fails', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('parallel'));
		expect(outcome.ok).toBe(false);
	});

	it('exactSize fails on the CLOSE error when ignoreErrorsAfterComplete is off', async () => {
		const outcome = await runScenario(
			behaviour,
			content,
			downloadRequest('exactSize', { ignoreErrorsAfterComplete: false }),
		);
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.step).toBe('close');
	});
});

describe('statUnsupported (only the directory listing reports sizes)', () => {
	const behaviour: MockBehaviour = { statUnsupported: true };

	it('stream works', async () => {
		expectIntact(await runScenario(behaviour, content, downloadRequest('stream')));
	});

	it('parallel fails (fastGet needs FSTAT/STAT)', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('parallel'));
		expect(outcome.ok).toBe(false);
	});

	it('exactSize with sizeSource=listing works', async () => {
		const outcome = await runScenario(
			behaviour,
			content,
			downloadRequest('exactSize', { sizeSource: 'listing' }),
		);
		expectIntact(outcome);
		expect(outcome.file?.sizeSourceUsed).toBe('listing');
	});

	it('auto falls through lstat → stat → listing', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('auto'));
		expectIntact(outcome);
		expect(outcome.file?.strategyUsed).toBe('exactSize');
		expect(outcome.file?.sizeSourceUsed).toBe('listing');
	});

	it('exactSize with sizeSource=lstat fails with a clear error', async () => {
		const outcome = await runScenario(
			behaviour,
			content,
			downloadRequest('exactSize', { sizeSource: 'lstat' }),
		);
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.step).toBe('size');
	});
});

describe('no size available before opening', () => {
	it('auto with sizeSource=fstat on a server without FSTAT streams on the same handle', async () => {
		const outcome = await runScenario(
			{ fstatUnsupported: true },
			content,
			downloadRequest('auto', { sizeSource: 'fstat' }),
		);
		expectIntact(outcome);
		expect(outcome.file?.strategyUsed).toBe('stream');
		expect(outcome.file?.warnings.join('\n')).toMatch(/fell back/);
		expect(outcome.server.stats.opens['/outbox/report.csv']).toBe(1);
	});

	it('auto with sizeSource=fstat uses FSTAT when the server supports it', async () => {
		const outcome = await runScenario(
			{},
			content,
			downloadRequest('auto', { sizeSource: 'fstat' }),
		);
		expectIntact(outcome);
		expect(outcome.file?.strategyUsed).toBe('exactSize');
		expect(outcome.file?.sizeSourceUsed).toBe('fstat');
	});
});

describe('shortReads (server returns fewer bytes than requested)', () => {
	it.each(ALL)('%s downloads the file intact', async (strategy) => {
		const outcome = await runScenario({ shortReads: 1000 }, content, downloadRequest(strategy));
		expectIntact(outcome);
	});

	it('exactSize keeps every READ inside the file', async () => {
		const outcome = await runScenario(
			{ shortReads: 777 },
			content,
			downloadRequest('exactSize', { concurrency: 3, chunkSize: 4096 }),
		);
		expectIntact(outcome);
		expect(readsBeyondSize(outcome)).toBe(0);
	});
});

describe('dropAfterBytes (connection lost mid-download)', () => {
	const behaviour: MockBehaviour = { dropAfterBytes: 50_000 };

	it.each(ALL)('%s fails with an error', async (strategy) => {
		const outcome = await runScenario(behaviour, content, downloadRequest(strategy));
		expect(outcome.ok).toBe(false);
	});

	it('exactSize reports "Incomplete download: received X of Y bytes"', async () => {
		const outcome = await runScenario(behaviour, content, downloadRequest('exactSize'));
		expect(outcome.ok).toBe(false);
		expect(outcome.error?.message).toMatch(
			new RegExp(`Incomplete download: received \\d+ of ${SIZE} bytes`),
		);
	});
});

describe('edge sizes', () => {
	it.each(ALL)('%s handles a 0-byte file', async (strategy) => {
		const empty = Buffer.alloc(0);
		const outcome = await runScenario({}, empty, downloadRequest(strategy));
		expectIntact(outcome, empty);
	});

	it('exactSize issues no READ for a 0-byte file', async () => {
		const outcome = await runScenario(
			{ deleteOnOpen: true },
			Buffer.alloc(0),
			downloadRequest('exactSize'),
		);
		expectIntact(outcome, Buffer.alloc(0));
		expect(outcome.server.stats.reads.length).toBe(0);
	});

	it.each(ALL)(
		'%s handles a 50 MB file',
		async (strategy) => {
			const big = randomContent(50 * 1024 * 1024);
			const outcome = await runScenario(
				{},
				big,
				downloadRequest(strategy, {
					chunkSize: 255 * 1024,
					concurrency: strategy === 'stream' ? 1 : 16,
				}),
			);
			expectIntact(outcome, big);
		},
		120_000,
	);

	it('exactSize handles a 50 MB file on a deleteOnOpen + fstatUnsupported server', async () => {
		const big = randomContent(50 * 1024 * 1024);
		const outcome = await runScenario(
			{ deleteOnOpen: true, fstatUnsupported: true },
			big,
			downloadRequest('exactSize', { chunkSize: 255 * 1024, concurrency: 1 }),
		);
		expectIntact(outcome, big);
		expect(readsBeyondSize(outcome)).toBe(0);
	}, 120_000);
});

describe('debug log', () => {
	it('records the protocol sequence (LSTAT before OPEN, no READ past the size)', async () => {
		const outcome = await runScenario(
			{ deleteOnOpen: true, fstatUnsupported: true },
			content,
			downloadRequest('auto'),
		);
		expectIntact(outcome);
		const ops = outcome.debug.map((e) => e.op);
		expect(ops.indexOf('LSTAT')).toBeGreaterThanOrEqual(0);
		expect(ops.indexOf('LSTAT')).toBeLessThan(ops.indexOf('OPEN'));
		expect(ops).toContain('CLOSE');
		expect(outcome.debug.some((e) => e.result === 'EOF')).toBe(false);
		expect(JSON.stringify(outcome.debug)).not.toMatch(/"test"|password/i);
	});
});
