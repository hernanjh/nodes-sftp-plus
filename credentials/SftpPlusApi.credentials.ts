import type { ICredentialType, Icon, INodeProperties } from 'n8n-workflow';

/**
 * SSH/SFTP connection settings. Tested by the SFTP Plus node (connect + REALPATH .),
 * see `methods.credentialTest` in SftpPlus.node.ts.
 */
export class SftpPlusApi implements ICredentialType {
	name = 'sftpPlusApi';

	displayName = 'SFTP Plus API';

	icon: Icon = {
		light: 'file:../nodes/SftpPlus/sftpPlus.svg',
		dark: 'file:../nodes/SftpPlus/sftpPlus.dark.svg',
	};

	documentationUrl = 'https://github.com/hernanjh/nodes-sftp-plus?tab=readme-ov-file#credentials';

	properties: INodeProperties[] = [
		{
			displayName: 'Host',
			name: 'host',
			type: 'string',
			required: true,
			default: '',
			placeholder: 'sftp.example.com',
		},
		{
			displayName: 'Port',
			name: 'port',
			type: 'number',
			required: true,
			default: 22,
		},
		{
			displayName: 'Username',
			name: 'username',
			type: 'string',
			required: true,
			default: '',
		},
		{
			displayName: 'Authentication',
			name: 'authType',
			type: 'options',
			default: 'password',
			options: [
				{ name: 'Password', value: 'password' },
				{ name: 'Private Key', value: 'privateKey' },
				{ name: 'Private Key + Passphrase', value: 'privateKeyPassphrase' },
				{
					name: 'Keyboard-Interactive',
					value: 'keyboardInteractive',
					description: 'Answers every server prompt with the password',
				},
			],
		},
		{
			displayName: 'Password',
			name: 'password',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			displayOptions: { show: { authType: ['password', 'keyboardInteractive'] } },
		},
		{
			displayName: 'Private Key',
			name: 'privateKey',
			type: 'string',
			typeOptions: { password: true, rows: 4 },
			default: '',
			description:
				'Private key in OpenSSH or PEM format. A key pasted on a single line is re-formatted automatically.',
			displayOptions: { show: { authType: ['privateKey', 'privateKeyPassphrase'] } },
		},
		{
			displayName: 'Passphrase',
			name: 'passphrase',
			type: 'string',
			typeOptions: { password: true },
			default: '',
			description: 'Passphrase used to decrypt the private key',
			displayOptions: { show: { authType: ['privateKeyPassphrase'] } },
		},
		{
			displayName: 'Host Key Fingerprint (SHA256)',
			name: 'hostFingerprint',
			type: 'string',
			default: '',
			placeholder: 'SHA256:AbCdEf...',
			description:
				'If set, the connection fails unless the server host key matches. Get it with: ssh-keyscan -t ed25519 sftp.example.com | ssh-keygen -lf -',
		},
		{
			displayName: 'Ready Timeout (Ms)',
			name: 'readyTimeout',
			type: 'number',
			default: 20000,
			description: 'How long to wait for the SSH handshake to complete',
		},
		{
			displayName: 'Keepalive Interval (Ms)',
			name: 'keepaliveInterval',
			type: 'number',
			default: 0,
			description: 'Send SSH keepalives every N ms (0 = disabled)',
		},
		{
			displayName: 'Keepalive Count Max',
			name: 'keepaliveCountMax',
			type: 'number',
			default: 3,
			description: 'Unanswered keepalives before disconnecting',
		},
		{
			displayName: 'Key Exchange Algorithms',
			name: 'algorithmsKex',
			type: 'string',
			default: '',
			placeholder: 'curve25519-sha256,diffie-hellman-group14-sha1',
			description: 'Comma-separated list. Leave empty to use the defaults.',
		},
		{
			displayName: 'Server Host Key Algorithms',
			name: 'algorithmsServerHostKey',
			type: 'string',
			default: '',
			placeholder: 'ssh-ed25519,rsa-sha2-256,ssh-rsa',
			description: 'Comma-separated list. Leave empty to use the defaults.',
		},
		{
			displayName: 'Cipher Algorithms',
			name: 'algorithmsCipher',
			type: 'string',
			default: '',
			placeholder: 'aes128-ctr,aes256-ctr,aes128-cbc',
			description: 'Comma-separated list. Leave empty to use the defaults.',
		},
		{
			displayName: 'HMAC Algorithms',
			name: 'algorithmsHmac',
			type: 'string',
			default: '',
			placeholder: 'hmac-sha2-256,hmac-sha1',
			description: 'Comma-separated list. Leave empty to use the defaults.',
		},
		{
			displayName: 'Compression Algorithms',
			name: 'algorithmsCompress',
			type: 'string',
			default: '',
			placeholder: 'none,zlib@openssh.com',
			description: 'Comma-separated list. Leave empty to use the defaults.',
		},
	];
}
