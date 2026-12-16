import { createReadStream } from 'fs';
import type {
	ICredentialDataDecryptedObject,
	ICredentialTestFunctions,
	ICredentialsDecrypted,
	IDataObject,
	IExecuteFunctions,
	INodeCredentialTestResult,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
} from 'n8n-workflow';
import { NodeConnectionTypes, NodeOperationError } from 'n8n-workflow';

import { connectionOptions, operationProperty, resourceProperty } from './descriptions/common';
import { downloadProperties } from './descriptions/download';
import {
	deleteProperties,
	listProperties,
	renameProperties,
	statProperties,
	uploadProperties,
} from './descriptions/other';
import { connect } from './lib/connection';
import type { SftpConnection, SftpPlusCredentials } from './lib/connection';
import { DebugLog } from './lib/debug-log';
import { downloadToTempFile } from './lib/download';
import type { AfterDownloadAction } from './lib/download';
import { toSftpError } from './lib/errors';
import {
	deleteRemote,
	listDirectory,
	parseMode,
	renameRemote,
	statPath,
	uploadFile,
} from './lib/operations';
import type { ReadStrategy, SizeMismatchPolicy, SizeSource } from './lib/types';

interface ConnectionOptions {
	debugLog?: boolean;
	reconnectPerItem?: boolean;
	timeout?: number;
}

export class SftpPlus implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'SFTP Plus',
		name: 'sftpPlus',
		icon: { light: 'file:sftpPlus.svg', dark: 'file:sftpPlus.dark.svg' },
		group: ['input', 'output'],
		version: 1,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description:
			'SFTP with configurable read strategies, for servers that delete files when they are downloaded',
		defaults: {
			name: 'SFTP Plus',
		},
		usableAsTool: true,
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		credentials: [
			{
				name: 'sftpPlusApi',
				required: true,
				testedBy: 'sftpPlusConnectionTest',
			},
		],
		properties: [
			resourceProperty,
			operationProperty,
			...downloadProperties,
			...uploadProperties,
			...listProperties,
			...statProperties,
			...deleteProperties,
			...renameProperties,
			connectionOptions,
		],
	};

	methods = {
		credentialTest: {
			async sftpPlusConnectionTest(
				this: ICredentialTestFunctions,
				credential: ICredentialsDecrypted,
			): Promise<INodeCredentialTestResult> {
				const credentials = credential.data as unknown as SftpPlusCredentials;
				let conn: SftpConnection | undefined;
				try {
					conn = await connect(credentials, { timeoutMs: 15000 });
					const home = await conn.sftp.realpath('.');
					return { status: 'OK', message: `Connection successful (home: ${home})` };
				} catch (error) {
					const err = toSftpError(error, 'connect');
					return {
						status: 'Error',
						message: err.suggestion ? `${err.message}. ${err.suggestion}` : err.message,
					};
				} finally {
					await conn?.end();
				}
			},
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const credentials = (await this.getCredentials<ICredentialDataDecryptedObject>(
			'sftpPlusApi',
		)) as unknown as SftpPlusCredentials;

		const firstOptions = this.getNodeParameter('connectionOptions', 0, {}) as ConnectionOptions;
		const log = new DebugLog(firstOptions.debugLog === true);
		let shared: SftpConnection | undefined;

		const getConnection = async (options: ConnectionOptions): Promise<SftpConnection> => {
			if (options.reconnectPerItem) {
				return await connect(credentials, { log, timeoutMs: options.timeout ?? 30000 });
			}
			if (!shared || shared.sftp.isClosed) {
				if (shared) await shared.end();
				shared = await connect(credentials, { log, timeoutMs: options.timeout ?? 30000 });
			}
			return shared;
		};

		try {
			for (let i = 0; i < items.length; i++) {
				const options = this.getNodeParameter('connectionOptions', i, {}) as ConnectionOptions;
				log.enabled = options.debugLog === true;
				const mark = log.mark();
				let conn: SftpConnection | undefined;
				try {
					conn = await getConnection(options);
					const operation = this.getNodeParameter('operation', i) as string;
					const output = await runOperation(this, conn, operation, i, items[i]);
					for (const item of output) {
						if (log.enabled) item.json._debug = log.since(mark) as unknown as IDataObject[];
						returnData.push(item);
					}
				} catch (error) {
					const err = toSftpError(error, 'connect');
					if (this.continueOnFail()) {
						returnData.push({
							json: {
								error: err.message,
								...err.toJSON(),
								...(log.enabled ? { _debug: log.since(mark) as unknown as IDataObject[] } : {}),
							},
							pairedItem: { item: i },
						});
						continue;
					}
					throw new NodeOperationError(this.getNode(), err.message, {
						itemIndex: i,
						description: err.suggestion,
					});
				} finally {
					if (options.reconnectPerItem && conn) await conn.end();
				}
			}
		} finally {
			if (shared) await shared.end();
		}

		return [returnData];
	}
}

async function runOperation(
	ctx: IExecuteFunctions,
	conn: SftpConnection,
	operation: string,
	i: number,
	item: INodeExecutionData,
): Promise<INodeExecutionData[]> {
	const pairedItem = { item: i };

	if (operation === 'download') {
		const path = ctx.getNodeParameter('path', i) as string;
		const binaryPropertyName = ctx.getNodeParameter('binaryPropertyName', i) as string;
		const readStrategy = ctx.getNodeParameter('readStrategy', i) as ReadStrategy;
		const sizeSource =
			readStrategy === 'auto' || readStrategy === 'exactSize'
				? (ctx.getNodeParameter('sizeSource', i) as SizeSource)
				: 'auto';
		const o = ctx.getNodeParameter('downloadOptions', i, {}) as IDataObject;
		const file = await downloadToTempFile(conn, path, {
			readStrategy,
			sizeSource,
			chunkSize: Math.max(1, Number(o.chunkSize ?? 32)) * 1024,
			concurrency: Number(o.concurrency ?? (readStrategy === 'parallel' ? 8 : 1)),
			verifySize: o.verifySize !== false,
			onSizeMismatch: (o.onSizeMismatch as SizeMismatchPolicy) ?? 'error',
			ignoreErrorsAfterComplete: o.ignoreErrorsAfterComplete !== false,
			afterDownload: (o.afterDownload as AfterDownloadAction) ?? 'none',
			moveToPath: o.moveToPath as string | undefined,
		});
		try {
			// Pass a stream so large files go straight to n8n's binary data storage.
			const binary = await ctx.helpers.prepareBinaryData(
				createReadStream(file.localPath),
				file.fileName,
			);
			const json: IDataObject = {
				path: file.path,
				fileName: file.fileName,
				size: file.size,
				expectedSize: file.expectedSize ?? null,
				complete: file.complete,
				strategyUsed: file.strategyUsed,
				sizeSourceUsed: file.sizeSourceUsed ?? null,
				durationMs: file.durationMs,
				warnings: file.warnings,
			};
			if (file.deleted) json.deleted = true;
			if (file.movedTo) json.movedTo = file.movedTo;
			return [
				{
					json,
					binary: { ...(item.binary ?? {}), [binaryPropertyName]: binary },
					pairedItem,
				},
			];
		} finally {
			await file.cleanup();
		}
	}

	if (operation === 'upload') {
		const path = ctx.getNodeParameter('path', i) as string;
		const isBinary = ctx.getNodeParameter('binaryData', i) as boolean;
		const o = ctx.getNodeParameter('uploadOptions', i, {}) as IDataObject;
		let content: Buffer | NodeJS.ReadableStream;
		if (isBinary) {
			const binaryPropertyName = ctx.getNodeParameter('binaryPropertyName', i) as string;
			const binaryData = ctx.helpers.assertBinaryData(i, binaryPropertyName);
			content = binaryData.id
				? await ctx.helpers.getBinaryStream(binaryData.id)
				: await ctx.helpers.getBinaryDataBuffer(i, binaryPropertyName);
		} else {
			content = Buffer.from(ctx.getNodeParameter('fileContent', i) as string, 'utf8');
		}
		const result = await uploadFile(
			conn.sftp,
			path,
			content as Buffer,
			{
				createDirectories: o.createDirectories === true,
				atomic: o.atomic === true,
				tempSuffix: (o.tempSuffix as string) || '.part',
				overwrite: o.overwrite !== false,
				mode: parseMode(o.mode),
			},
			conn.log,
		);
		return [{ json: { success: true, path: result.path, size: result.size }, pairedItem }];
	}

	if (operation === 'list') {
		const path = ctx.getNodeParameter('path', i) as string;
		const o = ctx.getNodeParameter('listOptions', i, {}) as IDataObject;
		const entries = await listDirectory(conn.sftp, path, {
			pattern: (o.pattern as string) || undefined,
			onlyFiles: o.onlyFiles === true,
			recursive: o.recursive === true,
			maxDepth: Number(o.maxDepth ?? 10),
			includeHidden: o.includeHidden === true,
		});
		return entries.map((entry) => ({ json: entry as unknown as IDataObject, pairedItem }));
	}

	if (operation === 'stat') {
		const path = ctx.getNodeParameter('path', i) as string;
		const result = await statPath(conn.sftp, path);
		return [{ json: result as unknown as IDataObject, pairedItem }];
	}

	if (operation === 'delete') {
		const path = ctx.getNodeParameter('path', i) as string;
		const o = ctx.getNodeParameter('deleteOptions', i, {}) as IDataObject;
		const result = await deleteRemote(conn.sftp, path, {
			directory: o.directory === true,
			recursive: o.recursive === true,
		});
		return [{ json: { success: true, path, deleted: result.deleted }, pairedItem }];
	}

	if (operation === 'rename') {
		const oldPath = ctx.getNodeParameter('oldPath', i) as string;
		const newPath = ctx.getNodeParameter('newPath', i) as string;
		const o = ctx.getNodeParameter('renameOptions', i, {}) as IDataObject;
		const result = await renameRemote(
			conn.sftp,
			oldPath,
			newPath,
			{ overwrite: o.overwrite === true, createDirectories: o.createDirectories === true },
			conn.log,
		);
		return [{ json: { success: true, ...result }, pairedItem }];
	}

	throw new NodeOperationError(ctx.getNode(), `Unsupported operation: ${operation}`, {
		itemIndex: i,
	});
}
