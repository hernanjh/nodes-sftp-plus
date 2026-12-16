import { createHash, randomBytes } from 'crypto';
import { promises as fs } from 'fs';

import { connect } from '../nodes/SftpPlus/lib/connection';
import type { SftpConnection, SftpPlusCredentials } from '../nodes/SftpPlus/lib/connection';
import { downloadToTempFile } from '../nodes/SftpPlus/lib/download';
import type { DownloadRequest, DownloadedFile } from '../nodes/SftpPlus/lib/download';
import type { ReadStrategy } from '../nodes/SftpPlus/lib/types';
import { startMockServer } from './mock-server/server';
import type { MockBehaviour, RunningMockServer } from './mock-server/server';

export const sha256 = (data: Buffer) => createHash('sha256').update(data).digest('hex');

export function credentialsFor(
	server: RunningMockServer,
	extra: Partial<SftpPlusCredentials> = {},
): SftpPlusCredentials {
	return {
		host: server.host,
		port: server.port,
		username: 'test',
		authType: 'password',
		password: 'test',
		...extra,
	};
}

export function downloadRequest(
	readStrategy: ReadStrategy,
	extra: Partial<DownloadRequest> = {},
): DownloadRequest {
	return {
		readStrategy,
		sizeSource: 'auto',
		chunkSize: 32 * 1024,
		concurrency: readStrategy === 'parallel' ? 8 : 1,
		verifySize: true,
		onSizeMismatch: 'error',
		ignoreErrorsAfterComplete: true,
		afterDownload: 'none',
		...extra,
	};
}

export interface ScenarioOutcome {
	ok: boolean;
	file?: DownloadedFile;
	content?: Buffer;
	error?: Error & { step?: string; suggestion?: string };
	server: RunningMockServer;
	debug: Array<{ op: string; detail?: string; result?: string }>;
}

/**
 * Start a mock server with `behaviour`, put `content` at `/outbox/report.csv`,
 * download it with `request` and return the outcome (the server is closed).
 */
export async function runScenario(
	behaviour: MockBehaviour,
	content: Buffer,
	request: DownloadRequest,
	path = '/outbox/report.csv',
): Promise<ScenarioOutcome> {
	const server = await startMockServer({ behaviour });
	server.fs.writeFile(path, content);
	let conn: SftpConnection | undefined;
	try {
		conn = await connect(credentialsFor(server), { debug: true, timeoutMs: 10000 });
		const file = await downloadToTempFile(conn, path, request);
		const data = await fs.readFile(file.localPath);
		await file.cleanup();
		return { ok: true, file, content: data, server, debug: conn.log.toJSON() };
	} catch (error) {
		return {
			ok: false,
			error: error as ScenarioOutcome['error'],
			server,
			debug: conn?.log.toJSON() ?? [],
		};
	} finally {
		await conn?.end();
		await server.close();
	}
}

export const randomContent = (size: number) => randomBytes(size);
