import type { IExecuteFunctions, ICredentialTestFunctions, INodeType } from 'n8n-workflow';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { SftpPlus } from '../nodes/SftpPlus/SftpPlus.node';
import { createExecuteContext, distNodePath, hasDist } from './fake-context';
import type { FakeItem } from './fake-context';
import { credentialsFor, randomContent, sha256 } from './helpers';
import { startMockServer } from './mock-server/server';
import type { MockBehaviour, RunningMockServer } from './mock-server/server';

type NodeCtor = new () => INodeType;

async function run(
	NodeClass: NodeCtor,
	server: RunningMockServer,
	params: Array<Record<string, unknown>> | Record<string, unknown>,
	extra: { items?: FakeItem[]; continueOnFail?: boolean } = {},
) {
	const node = new NodeClass();
	const ctx = createExecuteContext({ credentials: credentialsFor(server), params, ...extra });
	const [out] = await node.execute!.call(ctx as unknown as IExecuteFunctions);
	return out as unknown as Array<{
		json: Record<string, unknown>;
		binary?: Record<string, { data: string; fileName?: string }>;
		pairedItem?: { item: number };
	}>;
}

const download = (extra: Record<string, unknown> = {}) => ({
	resource: 'file',
	operation: 'download',
	path: '/outbox/report.csv',
	binaryPropertyName: 'data',
	readStrategy: 'auto',
	sizeSource: 'auto',
	downloadOptions: {},
	connectionOptions: {},
	...extra,
});

function suite(label: string, load: () => NodeCtor) {
	describe(label, () => {
		let server: RunningMockServer;
		const start = async (behaviour: MockBehaviour = {}) => {
			server = await startMockServer({ behaviour });
			return server;
		};
		afterEach(async () => server?.close());

		it('describes itself as "SFTP Plus" using its own credential', () => {
			const node = new (load())();
			expect(node.description.displayName).toBe('SFTP Plus');
			expect(node.description.name).toBe('sftpPlus');
			expect(node.description.credentials?.[0].name).toBe('sftpPlusApi');
		});

		it('downloads intact from a server that deletes on open and rejects FSTAT', async () => {
			await start({ deleteOnOpen: true, fstatUnsupported: true });
			const content = randomContent(150_000);
			server.fs.writeFile('/outbox/report.csv', content);
			const out = await run(load(), server, download({ connectionOptions: { debugLog: true } }));
			expect(out).toHaveLength(1);
			const item = out[0];
			expect(item.json).toMatchObject({
				path: '/outbox/report.csv',
				fileName: 'report.csv',
				size: 150_000,
				expectedSize: 150_000,
				complete: true,
				strategyUsed: 'exactSize',
				sizeSourceUsed: 'lstat',
			});
			const data = Buffer.from(item.binary!.data.data, 'base64');
			expect(sha256(data)).toBe(sha256(content));
			expect(item.binary!.data.fileName).toBe('report.csv');
			expect(Array.isArray(item.json._debug)).toBe(true);
			expect(server.fs.exists('/outbox/report.csv')).toBe(false);
		});

		it('reports a clear error with the step and suggestion (continueOnFail)', async () => {
			await start({ deleteOnOpen: true, fstatUnsupported: true });
			server.fs.writeFile('/outbox/report.csv', randomContent(10_000));
			const out = await run(load(), server, download({ readStrategy: 'stream' }), {
				continueOnFail: true,
			});
			expect(out[0].json.error).toMatch(/read@\d+ failed .*No such file/);
			expect(out[0].json.step).toBe('read');
			expect(out[0].json.suggestion).toMatch(/exactSize/);
			expect(out[0].pairedItem).toEqual({ item: 0 });
		});

		it('throws a NodeOperationError when continueOnFail is off', async () => {
			await start();
			await expect(run(load(), server, download({ path: '/outbox/missing.csv' }))).rejects.toThrow(
				/open failed .*missing\.csv/,
			);
		});

		it('processes several items over one connection', async () => {
			await start();
			server.fs.writeFile('/outbox/a.csv', 'a,1\n');
			server.fs.writeFile('/outbox/b.csv', 'b,2\n');
			const out = await run(
				load(),
				server,
				[download({ path: '/outbox/a.csv' }), download({ path: '/outbox/b.csv' })],
				{ items: [{ json: {} }, { json: {} }] },
			);
			expect(out.map((o) => Buffer.from(o.binary!.data.data, 'base64').toString())).toEqual([
				'a,1\n',
				'b,2\n',
			]);
			expect(out.map((o) => o.pairedItem)).toEqual([{ item: 0 }, { item: 1 }]);
		});

		it('reconnects per item when asked', async () => {
			await start();
			server.fs.writeFile('/outbox/a.csv', 'a');
			const out = await run(
				load(),
				server,
				[
					download({ path: '/outbox/a.csv', connectionOptions: { reconnectPerItem: true } }),
					download({ path: '/outbox/a.csv', connectionOptions: { reconnectPerItem: true } }),
				],
				{ items: [{ json: {} }, { json: {} }] },
			);
			expect(out).toHaveLength(2);
		});

		it('moves the file after download', async () => {
			await start();
			server.fs.writeFile('/outbox/report.csv', 'x');
			const out = await run(
				load(),
				server,
				download({ downloadOptions: { afterDownload: 'move', moveToPath: '/archive/{name}' } }),
			);
			expect(out[0].json.movedTo).toBe('/archive/report.csv');
			expect(server.fs.exists('/archive/report.csv')).toBe(true);
			expect(server.fs.exists('/outbox/report.csv')).toBe(false);
		});

		it('deletes the file after download, warning if it is already gone', async () => {
			await start({ deleteOnClose: true });
			server.fs.writeFile('/outbox/report.csv', 'x');
			const out = await run(
				load(),
				server,
				download({ downloadOptions: { afterDownload: 'delete' } }),
			);
			expect(out[0].json.warnings).toEqual(
				expect.arrayContaining([expect.stringMatching(/already gone/)]),
			);
		});

		it('lists, stats, uploads, renames and deletes', async () => {
			await start();
			server.fs.writeFile('/outbox/a.csv', 'a');
			server.fs.writeFile('/outbox/b.txt', 'bb');
			server.fs.writeFile('/outbox/sub/c.csv', 'ccc');

			const listed = await run(load(), server, {
				operation: 'list',
				path: '/outbox',
				listOptions: { pattern: '*.csv', recursive: true, onlyFiles: true },
			});
			expect(listed.map((o) => o.json.path)).toEqual(['/outbox/a.csv', '/outbox/sub/c.csv']);
			expect(listed[0].json).toMatchObject({ type: 'file', size: 1 });

			const stat = await run(load(), server, { operation: 'stat', path: '/outbox/b.txt' });
			expect(stat[0].json).toMatchObject({ exists: true, method: 'lstat', size: 2 });

			const uploaded = await run(
				load(),
				server,
				{
					operation: 'upload',
					path: '/inbox/new/report.csv',
					binaryData: true,
					binaryPropertyName: 'data',
					uploadOptions: { createDirectories: true, atomic: true, mode: '0640' },
				},
				{
					items: [
						{
							json: {},
							binary: {
								data: { data: Buffer.from('hello').toString('base64'), mimeType: 'text/plain' },
							},
						},
					],
				},
			);
			expect(uploaded[0].json).toMatchObject({ success: true, size: 5 });
			expect(server.fs.readFile('/inbox/new/report.csv')?.toString()).toBe('hello');
			expect(server.fs.exists('/inbox/new/report.csv.part')).toBe(false);

			await run(load(), server, {
				operation: 'rename',
				oldPath: '/outbox/a.csv',
				newPath: '/outbox/b.txt',
				renameOptions: { overwrite: true },
			});
			expect(server.fs.readFile('/outbox/b.txt')?.toString()).toBe('a');

			await run(load(), server, {
				operation: 'delete',
				path: '/outbox/sub',
				deleteOptions: { directory: true, recursive: true },
			});
			expect(server.fs.exists('/outbox/sub')).toBe(false);
		});

		it('credential test succeeds and fails clearly', async () => {
			await start();
			const node = new (load())() as INodeType & {
				methods: {
					credentialTest: Record<string, (this: unknown, c: unknown) => Promise<unknown>>;
				};
			};
			const test = node.methods.credentialTest.sftpPlusConnectionTest;
			const ctx = {} as ICredentialTestFunctions;
			await expect(
				test.call(ctx, { id: '1', name: 'c', type: 'sftpPlusApi', data: credentialsFor(server) }),
			).resolves.toMatchObject({ status: 'OK' });
			await expect(
				test.call(ctx, {
					id: '1',
					name: 'c',
					type: 'sftpPlusApi',
					data: credentialsFor(server, { password: 'wrong' }),
				}),
			).resolves.toMatchObject({
				status: 'Error',
				message: expect.stringMatching(/authentication/i),
			});
		});
	});
}

suite('SftpPlus node (source)', () => SftpPlus as unknown as NodeCtor);

// The published file bundles ssh2; make sure it really works on its own.
describe.runIf(hasDist())('SftpPlus node (bundled dist)', () => {
	let server: RunningMockServer;
	beforeEach(async () => {
		server = await startMockServer({ behaviour: { deleteOnOpen: true, fstatUnsupported: true } });
	});
	afterEach(async () => server.close());

	it('downloads with the bundled ssh2', async () => {
		// eslint-disable-next-line @typescript-eslint/no-require-imports
		const { SftpPlus: Bundled } = require(distNodePath) as { SftpPlus: NodeCtor };
		const content = randomContent(80_000);
		server.fs.writeFile('/outbox/report.csv', content);
		const out = await run(Bundled, server, download());
		expect(sha256(Buffer.from(out[0].binary!.data.data, 'base64'))).toBe(sha256(content));
		expect(out[0].json.strategyUsed).toBe('exactSize');
	});
});
