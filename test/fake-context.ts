/**
 * Minimal stand-in for n8n's IExecuteFunctions, enough to run SftpPlus.execute()
 * against the mock server. Only what the node uses is implemented.
 */
import { existsSync } from 'fs';
import type { Readable } from 'stream';

import type { SftpPlusCredentials } from '../nodes/SftpPlus/lib/connection';

export interface FakeBinary {
	data: string;
	fileName?: string;
	mimeType: string;
	fileSize?: string;
}

export interface FakeItem {
	json: Record<string, unknown>;
	binary?: Record<string, FakeBinary>;
}

async function toBuffer(data: Buffer | Readable): Promise<Buffer> {
	if (Buffer.isBuffer(data)) return data;
	const chunks: Buffer[] = [];
	for await (const chunk of data) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
	return Buffer.concat(chunks);
}

export function createExecuteContext(options: {
	credentials: SftpPlusCredentials;
	/** Parameters per item (falls back to the first entry) */
	params: Array<Record<string, unknown>> | Record<string, unknown>;
	items?: FakeItem[];
	continueOnFail?: boolean;
}) {
	const items: FakeItem[] = options.items ?? [{ json: {} }];
	const paramsFor = (i: number): Record<string, unknown> =>
		Array.isArray(options.params) ? (options.params[i] ?? options.params[0]) : options.params;

	return {
		getInputData: () => items,
		getNodeParameter: (name: string, i: number, fallback?: unknown) => {
			const value = paramsFor(i)[name];
			if (value === undefined) {
				if (fallback !== undefined) return fallback;
				throw new Error(`Missing parameter "${name}" in fake context`);
			}
			return value;
		},
		getCredentials: async () => options.credentials,
		continueOnFail: () => options.continueOnFail === true,
		getNode: () => ({
			id: 'test',
			name: 'SFTP Plus',
			type: 'n8n-nodes-sftp-plus.sftpPlus',
			typeVersion: 1,
			position: [0, 0],
			parameters: {},
		}),
		helpers: {
			prepareBinaryData: async (
				data: Buffer | Readable,
				fileName?: string,
			): Promise<FakeBinary> => {
				const buffer = await toBuffer(data);
				return {
					data: buffer.toString('base64'),
					fileName,
					mimeType: 'application/octet-stream',
					fileSize: String(buffer.length),
				};
			},
			assertBinaryData: (i: number, name: string) => {
				const binary = items[i].binary?.[name];
				if (!binary) throw new Error(`No binary field "${name}"`);
				return binary;
			},
			getBinaryDataBuffer: async (i: number, name: string) =>
				Buffer.from(items[i].binary?.[name]?.data ?? '', 'base64'),
			getBinaryStream: async () => {
				throw new Error('not used: fake binaries have no id');
			},
		},
	};
}

export const distNodePath = `${__dirname}/../dist/nodes/SftpPlus/SftpPlus.node.js`;
export const hasDist = () => existsSync(distNodePath);
