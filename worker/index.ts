import { handler } from "./app";

// Durable Object classes must be exported from the Worker entrypoint.
export { SyncHub } from "./do/sync-hub";
// Deprecated: no longer used (credentials are sealed with BACKUP_ENCRYPTION_KEY in D1). Kept exported
// because the existing Durable Object migration (wrangler.jsonc "v1") declares this class.
export { CredentialVault } from "./do/credential-vault";

export default handler;
