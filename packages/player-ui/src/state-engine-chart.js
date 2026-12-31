/*
 * Contract chart loader for the player state-engine adapter.
 *
 * Node source/tests read the contract JSON directly through node:fs (keeps
 * Node 18 compatibility: no JSON import attributes). The browser bundle never
 * reads the filesystem: build.mjs parses the same contract file and defines
 * __CLIENT_PLAYER_CHART__ with that value, so the contract stays the single
 * source of truth and the chart is not duplicated outside it.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

let cachedChart = null;

function findContractChart() {
  let directory = process.cwd();
  for (;;) {
    const candidate = resolve(
      directory,
      'packages/state-engine/contract/charts/client-player.json',
    );
    if (existsSync(candidate)) return candidate;
    const parent = dirname(directory);
    if (parent === directory) break;
    directory = parent;
  }
  throw new Error(
    'client-player.json not found from ' + process.cwd() +
      ' (run from the repository root)',
  );
}

export function loadClientPlayerChart() {
  if (cachedChart !== null) return cachedChart;
  if (typeof __CLIENT_PLAYER_CHART__ !== 'undefined') {
    cachedChart = typeof __CLIENT_PLAYER_CHART__ === 'string'
      ? JSON.parse(__CLIENT_PLAYER_CHART__)
      : __CLIENT_PLAYER_CHART__;
    return cachedChart;
  }
  cachedChart = JSON.parse(readFileSync(findContractChart(), 'utf8'));
  return cachedChart;
}
