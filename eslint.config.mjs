import { configWithoutCloudSupport } from '@n8n/node-cli/eslint';

// This node opens raw TCP/SSH connections and uses Node.js built-ins (fs, os, stream),
// which n8n Cloud does not allow, so it uses the self-hosted ruleset.
export default configWithoutCloudSupport;
