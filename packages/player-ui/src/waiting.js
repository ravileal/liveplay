/* Text of the "waiting for data" overlay — pure, no DOM, no network. */

// How long the picture may stay frozen before the overlay shows up.
export const WAIT_MS = 4000;

// Transmission: 0 = stopped. 1/2 = checking, 3..6 = downloading/seeding.
export const STATUS_STOPPED = 0;

/* Fraction (0..1, the way Transmission reports it) -> "12,3". Returns null when
   there is no number to show: an overlay without a percentage beats an invented
   "0,0%". The ring is the one node that paints it (chrome.setLoading). */
export function pct(fraction) {
  if (fraction === null || fraction === undefined || fraction === '') return null;
  const value = Number(fraction);
  if (!Number.isFinite(value)) return null;
  const percent = value * 100;
  if (!Number.isFinite(percent)) return null;
  return Math.min(100, Math.max(0, percent)).toFixed(1).replace('.', ',');
}

/* Bytes per second -> "1,2 MB/s", the same pt-BR comma the percentage used.
   Decimal steps (kB, MB, GB) because that is how Transmission reports a rate.
   Zero, negative and junk give null: a stalled transfer has no speed to show,
   and "0,0 kB/s" is noise on screen. */
export function rate(bytesPerSecond) {
  const value = Number(bytesPerSecond);
  if (!Number.isFinite(value) || value <= 0) return null;
  if (value < 1000) return Math.round(value) + ' B/s';
  const units = ['kB/s', 'MB/s', 'GB/s', 'TB/s'];
  let amount = value / 1000;
  let unit = 0;
  while (amount >= 1000 && unit < units.length - 1) {
    amount /= 1000;
    unit += 1;
  }
  return amount.toFixed(1).replace('.', ',') + ' ' + units[unit];
}

/* waitingLabel({peers, rate, status}) -> text of the pill that hangs BELOW the
   ring. The percentage is deliberately absent: the ring paints it, and the
   same number in two nodes 8 px apart is the bug this shape exists to prevent.
   What is left is exactly what the ring cannot say — peers and speed.
     {peers: 7, rate: 1200000} -> "Aguardando dados… 7 peers · 1,2 MB/s"
     {peers: 1}                -> "Aguardando dados… 1 peer"
     {status: 0}               -> "Download parado"
     {}                        -> "Aguardando dados…" */
export function waitingLabel(torrent) {
  const t = torrent && typeof torrent === 'object' ? torrent : {};
  if (Number(t.status) === STATUS_STOPPED) return 'Download parado';

  const parts = [];
  let peers = Number(t.peers);
  if (Number.isFinite(peers) && peers > 0) {
    peers = Math.floor(peers);
    parts.push(peers + (peers === 1 ? ' peer' : ' peers'));
  }
  const speed = rate(t.rate);
  if (speed) parts.push(speed);

  return parts.length ? 'Aguardando dados… ' + parts.join(' · ') : 'Aguardando dados…';
}

export default { WAIT_MS, STATUS_STOPPED, pct, rate, waitingLabel };
