/* Text of the "waiting for data" overlay — pure, no DOM, no network. */

// How long the picture may stay frozen before the overlay shows up.
export const WAIT_MS = 4000;

// Transmission: 0 = stopped. 1/2 = checking, 3..6 = downloading/seeding.
export const STATUS_STOPPED = 0;

/* Fraction (0..1, the way Transmission reports it) -> "12,3". Returns null when
   there is no number to show: an overlay without a percentage beats an invented
   "0,0%". */
export function pct(fraction) {
  if (fraction === null || fraction === undefined || fraction === '') return null;
  const value = Number(fraction);
  if (!Number.isFinite(value)) return null;
  const percent = value * 100;
  if (!Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, percent)).toFixed(1).replace('.', ',');
}

/* waitingLabel({percentDone, peers, status}) -> string for the overlay.
     {percentDone: 0}                -> "Aguardando dados… 0,0%"
     {percentDone: 0.994, peers: 3}  -> "Aguardando dados… 99,4% · 3 peers"
     {status: 0}                     -> "Download parado"
     {}                              -> "Aguardando dados…" */
export function waitingLabel(torrent) {
  const t = torrent && typeof torrent === 'object' ? torrent : {};
  if (Number(t.status) === STATUS_STOPPED) return 'Download parado';

  let text = 'Aguardando dados…';
  const percent = pct(t.percentDone);
  if (percent !== null) text += ' ' + percent + '%';

  let peers = Number(t.peers);
  if (Number.isFinite(peers) && peers > 0) {
    peers = Math.floor(peers);
    text += ' · ' + peers + (peers === 1 ? ' peer' : ' peers');
  }
  return text;
}

export default { WAIT_MS, STATUS_STOPPED, pct, waitingLabel };
