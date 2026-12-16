import type { INodeProperties } from 'n8n-workflow';

export const resourceProperty: INodeProperties = {
	displayName: 'Resource',
	name: 'resource',
	type: 'options',
	noDataExpression: true,
	options: [{ name: 'File', value: 'file' }],
	default: 'file',
};

export const operationProperty: INodeProperties = {
	displayName: 'Operation',
	name: 'operation',
	type: 'options',
	noDataExpression: true,
	displayOptions: { show: { resource: ['file'] } },
	options: [
		{
			name: 'Delete',
			value: 'delete',
			description: 'Delete a file or directory',
			action: 'Delete a file',
		},
		{
			name: 'Download',
			value: 'download',
			description: 'Download a file as binary data',
			action: 'Download a file',
		},
		{
			name: 'List',
			value: 'list',
			description: 'List the contents of a directory',
			action: 'List a directory',
		},
		{
			name: 'Rename / Move',
			value: 'rename',
			description: 'Rename or move a file or directory',
			action: 'Rename or move a file',
		},
		{
			name: 'Stat',
			value: 'stat',
			description: 'Get the attributes of a path and which STAT methods the server supports',
			action: 'Get file attributes',
		},
		{
			name: 'Upload',
			value: 'upload',
			description: 'Upload binary data or text',
			action: 'Upload a file',
		},
	],
	default: 'download',
};

export const connectionOptions: INodeProperties = {
	displayName: 'Connection Options',
	name: 'connectionOptions',
	type: 'collection',
	placeholder: 'Add Option',
	default: {},
	displayOptions: { show: { resource: ['file'] } },
	options: [
		{
			displayName: 'Debug Log',
			name: 'debugLog',
			type: 'boolean',
			default: false,
			description:
				'Whether to return the SFTP request sequence (OPEN, READ, CLOSE, STAT...) with timings in the _debug output field. Secrets are never logged.',
		},
		{
			displayName: 'Reconnect Per Item',
			name: 'reconnectPerItem',
			type: 'boolean',
			default: false,
			description:
				'Whether to open a new connection for every item, for servers that close the session after each transfer',
		},
		{
			displayName: 'Timeout (Ms)',
			name: 'timeout',
			type: 'number',
			default: 30000,
			description: 'Timeout for each SFTP request',
		},
	],
};
