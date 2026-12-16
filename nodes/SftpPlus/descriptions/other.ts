import type { INodeProperties } from 'n8n-workflow';

const op = (operation: string) => ({ resource: ['file'], operation: [operation] });

export const uploadProperties: INodeProperties[] = [
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/inbox/report.csv',
		description: 'Remote path of the file to create',
		displayOptions: { show: op('upload') },
	},
	{
		displayName: 'Binary File',
		name: 'binaryData',
		type: 'boolean',
		default: true,
		description: 'Whether the content comes from a binary field (otherwise from text)',
		displayOptions: { show: op('upload') },
	},
	{
		displayName: 'Input Binary Field',
		name: 'binaryPropertyName',
		type: 'string',
		required: true,
		default: 'data',
		hint: 'The name of the input binary field containing the file to upload',
		displayOptions: { show: { ...op('upload'), binaryData: [true] } },
	},
	{
		displayName: 'File Content',
		name: 'fileContent',
		type: 'string',
		default: '',
		typeOptions: { rows: 4 },
		description: 'Text content of the file',
		displayOptions: { show: { ...op('upload'), binaryData: [false] } },
	},
	{
		displayName: 'Options',
		name: 'uploadOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: op('upload') },
		options: [
			{
				displayName: 'Atomic (Temp Name + Rename)',
				name: 'atomic',
				type: 'boolean',
				default: false,
				description:
					'Whether to upload to a temporary name and rename it at the end, so readers never see a partial file',
			},
			{
				displayName: 'Create Directories',
				name: 'createDirectories',
				type: 'boolean',
				default: false,
				description: 'Whether to create missing parent directories',
			},
			{
				displayName: 'Overwrite',
				name: 'overwrite',
				type: 'boolean',
				default: true,
				description: 'Whether to replace an existing file',
			},
			{
				displayName: 'Permissions (Octal)',
				name: 'mode',
				type: 'string',
				default: '',
				placeholder: '0644',
				description: 'Permissions for the uploaded file. Leave empty for the server default.',
			},
			{
				displayName: 'Temp Suffix',
				name: 'tempSuffix',
				type: 'string',
				default: '.part',
				displayOptions: { show: { atomic: [true] } },
			},
		],
	},
];

export const listProperties: INodeProperties[] = [
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '/',
		placeholder: '/outbox',
		description: 'Remote directory to list',
		displayOptions: { show: op('list') },
	},
	{
		displayName: 'Options',
		name: 'listOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: op('list') },
		options: [
			{
				displayName: 'Include Hidden',
				name: 'includeHidden',
				type: 'boolean',
				default: false,
				description: 'Whether to include entries whose name starts with a dot',
			},
			{
				displayName: 'Max Depth',
				name: 'maxDepth',
				type: 'number',
				default: 10,
				typeOptions: { minValue: 1 },
				description: 'Levels to descend when recursive (1 = only the given directory)',
				displayOptions: { show: { recursive: [true] } },
			},
			{
				displayName: 'Only Files',
				name: 'onlyFiles',
				type: 'boolean',
				default: false,
				description: 'Whether to return only regular files',
			},
			{
				displayName: 'Pattern',
				name: 'pattern',
				type: 'string',
				default: '',
				placeholder: '*.csv',
				description: 'Glob applied to the entry name: *, ?, [abc], {csv,txt}',
			},
			{
				displayName: 'Recursive',
				name: 'recursive',
				type: 'boolean',
				default: false,
				description: 'Whether to list subdirectories too',
			},
		],
	},
];

export const statProperties: INodeProperties[] = [
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/outbox/report.csv',
		displayOptions: { show: op('stat') },
	},
];

export const deleteProperties: INodeProperties[] = [
	{
		displayName: 'Path',
		name: 'path',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/outbox/report.csv',
		displayOptions: { show: op('delete') },
	},
	{
		displayName: 'Options',
		name: 'deleteOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: op('delete') },
		options: [
			{
				displayName: 'Directory',
				name: 'directory',
				type: 'boolean',
				default: false,
				description: 'Whether the path is a directory (must be empty unless Recursive is on)',
			},
			{
				displayName: 'Recursive',
				name: 'recursive',
				type: 'boolean',
				default: false,
				description: 'Whether to delete the directory and everything inside it',
				displayOptions: { show: { directory: [true] } },
			},
		],
	},
];

export const renameProperties: INodeProperties[] = [
	{
		displayName: 'Old Path',
		name: 'oldPath',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/outbox/report.csv',
		displayOptions: { show: op('rename') },
	},
	{
		displayName: 'New Path',
		name: 'newPath',
		type: 'string',
		required: true,
		default: '',
		placeholder: '/archive/report.csv',
		displayOptions: { show: op('rename') },
	},
	{
		displayName: 'Options',
		name: 'renameOptions',
		type: 'collection',
		placeholder: 'Add Option',
		default: {},
		displayOptions: { show: op('rename') },
		options: [
			{
				displayName: 'Create Directories',
				name: 'createDirectories',
				type: 'boolean',
				default: false,
				description: 'Whether to create missing parent directories of the new path',
			},
			{
				displayName: 'Overwrite',
				name: 'overwrite',
				type: 'boolean',
				default: false,
				description:
					'Whether to replace an existing target (uses posix-rename@openssh.com when available, otherwise deletes the target first)',
			},
		],
	},
];
