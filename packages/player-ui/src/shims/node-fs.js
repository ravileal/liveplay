function unavailable() {
  throw new Error('node:fs is unavailable in the player bundle');
}
export function existsSync() { return unavailable(); }
export function readdirSync() { return unavailable(); }
export function readFileSync() { return unavailable(); }
