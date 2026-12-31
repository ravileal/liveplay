function unavailable() {
  throw new Error('node:path is unavailable in the player bundle');
}
export function dirname() { return unavailable(); }
export function resolve() { return unavailable(); }
const path = {
  join(...parts) { return parts.join('/'); },
  dirname,
  resolve,
};
export default path;
