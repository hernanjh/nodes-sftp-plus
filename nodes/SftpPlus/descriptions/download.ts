import type { INodeProperties } from 'n8n-workflow';

const show = { resource: ['file'], operation: ['download'] };

export const downloadProperties: INodeProperties[] = [
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/outbox/report.csv',
		description: 'Remote path of the file to download',
		displayOptions: { show },
	},
	{
		displayName: 'Put Output File in Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the output binary field to put the file in',
		displayOptions: { show },
	},
	{
		displayName: 'Read Strategy',
		name: 'readStrategy',
		type: 'options',
		default: 'auto',
		displayOptions: { show },
		options: [
			{
				name: 'Auto',
				value: 'auto',
				description:
					'Exact size when the size can be obtained before opening; otherwise read until EOF on the same handle',
			},
			{
				name: 'Exact Size (WinSCP-Like)',
				value: 'exactSize',
				description:
					'Get the size by path, open once, read exactly that many bytes and never ask for EOF. For servers that delete files on open, close or EOF.',
			},
			{
				name: 'Parallel (fastGet)',
				value: 'parallel',
				description:
					'Concurrent reads sized with FSTAT. Fast on big files; needs FSTAT/STAT after opening.',
			},
			{
				name: 'Stream Until EOF',
				value: 'stream',
				description:
					'Sequential reads until the server answers EOF (what the built-in FTP node does)',
			},
		],
	},
	{
		displayName: 'Size Source',
		name: 'sizeSource',
		type: 'options',
		default: 'auto',
		description: 'Where to get the file size from before reading',
		displayOptions: { show: { ...show, readStrategy: ['auto', 'exactSize'] } },
		options: [
			{
				name: 'Auto',
				value: 'auto',
				description:
					'LSTAT, then STAT, then the parent directory listing, then FSTAT after opening',
			},
			{
				name: 'Directory Listing',
				value: 'listing',
				description: 'READDIR of the parent directory (as WinSCP)',
			},
			{ name: 'FSTAT (After Open)', value: 'fstat', description: 'Attributes of the open handle' },
			{ name: 'LSTAT', value: 'lstat', description: 'Attributes of the path' },
			{ name: 'STAT', value: 'stat', description: 'Attributes of the path, following symlinks' },
		],
	},
	{
		displayName: 'Options',
		name: 'downloadOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show },
		options: [
			{
				displayName: 'After Download',
				name: 'afterDownload',
				type: 'options',
				default: 'none',
				description:
					'What to do with the remote file once it was downloaded completely. For servers that do not delete files themselves.',
				options: [
					{ name: 'Nothing', value: 'none' },
					{ name: 'Delete', value: 'delete' },
					{ name: 'Move', value: 'move' },
				],
			},
			{
				displayName: 'Chunk Size (KB)',
				name: 'chunkSize',
				type: 'number',
				default: 32,
				typeOptions: { minValue: 1, maxValue: 1024 },
				description:
					'Bytes requested per READ. ssh2 splits larger requests to what the server accepts (about 31 KB for most servers, 254 KB for OpenSSH).',
			},
			{
				displayName: 'Ignore Errors After Complete',
				name: 'ignoreErrorsAfterComplete',
				type: 'boolean',
				default: true,
				description:
					'Whether to ignore errors (CLOSE, NO_SUCH_FILE, disconnect) that happen once every expected byte was received. They are reported in the warnings output field.',
			},
			{
				displayName: 'Move To',
				name: 'moveToPath',
				type: 'string',
				default: '',
				placeholder: '/archive/{date}/{name}',
				description:
					'Target path for "After Download: Move". Tokens: {name}, {date} (YYYY-MM-DD), {datetime}. A path ending in / keeps the file name.',
				displayOptions: { show: { afterDownload: ['move'] } },
			},
			{
				displayName: 'On Size Mismatch',
				name: 'onSizeMismatch',
				type: 'options',
				default: 'error',
				options: [
					{ name: 'Error', value: 'error', description: 'Fail the item' },
					{
						name: 'Warn',
						value: 'warn',
						description: 'Return what was received and set complete to false in the output',
					},
				],
			},
			{
				displayName: 'Read Concurrency',
				name: 'concurrency',
				type: 'number',
				default: 1,
				typeOptions: { minValue: 1, maxValue: 64 },
				description:
					'READ requests in flight (exact size / parallel). With exact size, values above 1 may fail on servers that delete the file when the last block is delivered while earlier blocks are pending.',
			},
			{
				displayName: 'Verify Size',
				name: 'verifySize',
				type: 'boolean',
				default: true,
				description: 'Whether to check that the bytes received match the expected size',
			},
		],
	},
];
