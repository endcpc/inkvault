// Test-only module resolution for importing the Worker source under Node:
//  - extensionless relative imports ("./auth") resolve to the .ts file (as the bundler does);
//  - "cloudflare:workers" is replaced by a tiny stub (Durable Object base class).
import { register } from "node:module";
register("./resolve-hooks.mjs", import.meta.url);
