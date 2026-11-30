import { env } from '../../config/env.js';
import { parseKeyRing } from '../../shared/crypto/key-ring.js';
import { createSecretsService, type SecretsService } from './secrets.js';

// The server's secrets service, built once from the validated configuration. If the key is
// missing or malformed the configuration check has already stopped the server from starting;
// this second check exists so that a future change to the config module can never turn into
// "store secrets without a working key".
const ring = parseKeyRing({
  key: env.ENCRYPTION_KEY,
  version: env.ENCRYPTION_KEY_VERSION,
  oldKeys: env.ENCRYPTION_OLD_KEYS,
});
if (!ring.ok) {
  throw new Error(`Encryption is not configured correctly:\n  - ${ring.problems.join('\n  - ')}`);
}

export const secrets: SecretsService = createSecretsService(ring.ring);
