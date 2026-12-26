export const BIN = 0.1;
const RATIOS = [1, 25 / 23.976, 23.976 / 25, 24 / 23.976, 23.976 / 24, 25 / 24, 24 / 25];

function fft(re, im, invert) {
  const n = re.length;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      [re[i], re[j]] = [re[j], re[i]];
      [im[i], im[j]] = [im[j], im[i]];
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = ((invert ? 2 : -2) * Math.PI) / len;
    const wr = Math.cos(ang);
    const wi = Math.sin(ang);
    for (let i = 0; i < n; i += len) {
      let cr = 1;
      let ci = 0;
      for (let k = 0; k < len / 2; k++) {
        const a = i + k;
        const b = a + len / 2;
        const xr = re[b] * cr - im[b] * ci;
        const xi = re[b] * ci + im[b] * cr;
        re[b] = re[a] - xr;
        im[b] = im[a] - xi;
        re[a] += xr;
        im[a] += xi;
        const ncr = cr * wr - ci * wi;
        ci = cr * wi + ci * wr;
        cr = ncr;
      }
    }
  }
  if (invert) for (let i = 0; i < n; i++) { re[i] /= n; im[i] /= n; }
}

function rasterize(cues, n, ratio = 1, offset = 0) {
  const sig = new Float64Array(n);
  for (const c of cues) {
    const s = Math.max(0, Math.floor((c.start * ratio + offset) / BIN));
    const e = Math.min(n, Math.ceil((c.end * ratio + offset) / BIN));
    for (let i = s; i < e; i++) sig[i] = 1;
  }
  return sig;
}

// Reference: speech intervals plus the windows where the reference is known.
// Inside a window: speech = +1, silence = -1. Outside: 0 (unknown).
export function referenceSignal(ref, n) {
  const sig = new Float64Array(n);
  for (const [ws, we] of ref.windows) {
    for (let i = Math.max(0, Math.floor(ws / BIN)); i < Math.min(n, Math.ceil(we / BIN)); i++) sig[i] = -1;
  }
  for (const [s, e] of ref.speech) {
    for (let i = Math.max(0, Math.floor(s / BIN)); i < Math.min(n, Math.ceil(e / BIN)); i++) if (sig[i] !== 0) sig[i] = 1;
  }
  return sig;
}

// Cross-correlation of target against reference for all lags via FFT.
function correlate(refSig, tgtSig, size) {
  const ar = new Float64Array(size);
  const ai = new Float64Array(size);
  const br = new Float64Array(size);
  const bi = new Float64Array(size);
  ar.set(refSig);
  br.set(tgtSig);
  fft(ar, ai, false);
  fft(br, bi, false);
  for (let i = 0; i < size; i++) {
    const r = ar[i] * br[i] + ai[i] * bi[i];
    const im = ai[i] * br[i] - ar[i] * bi[i];
    ar[i] = r;
    ai[i] = im;
  }
  fft(ar, ai, true);
  return ar; // ar[lag] = sum ref[i+lag] * tgt[i] (circular)
}

function stats(arr, idxs) {
  let sum = 0;
  let sq = 0;
  for (const i of idxs) { sum += arr[i]; sq += arr[i] * arr[i]; }
  const mean = sum / idxs.length;
  return { mean, std: Math.sqrt(Math.max(1e-9, sq / idxs.length - mean * mean)) };
}

function scoreAt(refSig, cues, ratio, offset) {
  let score = 0;
  for (const c of cues) {
    const s = Math.max(0, Math.floor((c.start * ratio + offset) / BIN));
    const e = Math.min(refSig.length, Math.ceil((c.end * ratio + offset) / BIN));
    for (let i = s; i < e; i++) score += refSig[i];
  }
  return score;
}

function coveredBins(refSig, cues, ratio, offset) {
  let n = 0;
  for (const c of cues) {
    const s = Math.max(0, Math.floor((c.start * ratio + offset) / BIN));
    const e = Math.min(refSig.length, Math.ceil((c.end * ratio + offset) / BIN));
    for (let i = s; i < e; i++) if (refSig[i] !== 0) n++;
  }
  return n;
}

export function globalAlign(ref, cues, { maxShift = 600 } = {}) {
  const lastEnd = Math.max(...cues.map((c) => c.end), ...ref.windows.map((w) => w[1]));
  const n = Math.ceil((lastEnd * 1.05 + maxShift) / BIN) + 10;
  const refSig = referenceSignal(ref, n);
  let size = 1;
  while (size < n * 2) size <<= 1;
  const maxLag = Math.round(maxShift / BIN);
  let best = null;
  for (const ratio of RATIOS) {
    const corr = correlate(refSig, rasterize(cues, n, ratio), size);
    const lags = [];
    for (let l = -maxLag; l <= maxLag; l++) lags.push(l < 0 ? size + l : l);
    const { mean, std } = stats(corr, lags);
    for (let l = -maxLag; l <= maxLag; l++) {
      const v = corr[l < 0 ? size + l : l];
      if (!best || v > best.score) best = { ratio, offset: l * BIN, score: v, z: (v - mean) / std };
    }
  }
  const baseline = scoreAt(refSig, cues, 1, 0);
  return { ...best, baseline, refSig };
}

// Re-fit offsets per chunk so cuts / ad breaks / recaps are handled.
export function refineChunks(refSig, cues, ratio, offset, { chunk = 120, range = 30, minGain = 10 } = {}) {
  const out = cues.map((c) => ({ ...c }));
  const groups = [];
  let cur = [];
  for (const c of out) {
    if (cur.length && c.start - cur[0].start > chunk) { groups.push(cur); cur = []; }
    cur.push(c);
  }
  if (cur.length) groups.push(cur);
  const offsets = [];
  for (const g of groups) {
    const known = coveredBins(refSig, g, ratio, offset);
    const base = scoreAt(refSig, g, ratio, offset);
    let bestOff = offset;
    let bestScore = base;
    if (known >= 60) {
      for (let d = -range; d <= range; d += BIN) {
        const s = scoreAt(refSig, g, ratio, offset + d);
        if (s > bestScore) { bestScore = s; bestOff = offset + d; }
      }
    }
    const gain = bestScore - base;
    offsets.push(gain >= minGain && gain >= 0.25 * known ? bestOff : offset);
  }
  // A cut rarely falls on a chunk boundary: move each boundary between two different
  // offsets to the cue where the switch scores best, so lines near the cut follow it.
  const per = groups.map((g, gi) => g.map(() => offsets[gi]));
  for (let gi = 0; gi + 1 < groups.length; gi++) {
    const a = offsets[gi];
    const b = offsets[gi + 1];
    if (a === b) continue;
    const both = [...groups[gi], ...groups[gi + 1]];
    const sa = both.map((c) => scoreAt(refSig, [c], ratio, a));
    const sb = both.map((c) => scoreAt(refSig, [c], ratio, b));
    let tail = sb.reduce((x, y) => x + y, 0);
    let head = 0;
    let bestK = groups[gi].length;
    let best = -Infinity;
    for (let k = 0; k <= both.length; k++) {
      if (head + tail > best + 1e-9 || (Math.abs(head + tail - best) <= 1e-9 && Math.abs(k - groups[gi].length) < Math.abs(bestK - groups[gi].length))) {
        best = head + tail;
        bestK = k;
      }
      if (k < both.length) { head += sa[k]; tail -= sb[k]; }
    }
    const n1 = groups[gi].length;
    for (let k = 0; k < both.length; k++) {
      const v = k < bestK ? a : b;
      if (k < n1) per[gi][k] = v;
      else per[gi + 1][k - n1] = v;
    }
  }
  groups.forEach((g, gi) => {
    g.forEach((c, k) => {
      c.start = c.start * ratio + per[gi][k];
      c.end = c.end * ratio + per[gi][k];
    });
  });
  for (let i = 1; i < out.length; i++) {
    if (out[i].start < out[i - 1].start) out[i].start = out[i - 1].start;
    // Where the timeline jumps back at a cut, shorten the earlier line instead of stacking two lines.
    if (out[i - 1].end > out[i].start && out[i].start - out[i - 1].start >= 0.3) out[i - 1].end = out[i].start;
    if (out[i].end < out[i].start + 0.3) out[i].end = out[i].start + 0.3;
  }
  return { cues: out, offsets };
}

// Per-line offsets via Viterbi (alass-style): every line may take any offset within
// ±range of the global one, and changing offset between lines costs `penalty`, so the
// timeline only jumps where the reference clearly supports a cut. Jumping backwards in
// time (curStart < prevEnd) also pays the positive reference mass of the overlapped
// stretch so Viterbi cannot double-count a dense region (e.g. an OP/ED song) twice.
export function refineLines(refSig, cues, ratio, offset, { range = 30, penalty = 150, starts = null } = {}) {
  const pre = new Float64Array(refSig.length + 1);
  const posPre = new Float64Array(refSig.length + 1);
  for (let i = 0; i < refSig.length; i++) {
    pre[i + 1] = pre[i] + refSig[i];
    posPre[i + 1] = posPre[i] + (refSig[i] > 0 ? refSig[i] : 0);
  }
  const R = Math.round(range / BIN);
  const D = 2 * R + 1;
  const n = cues.length;
  const back = new Int32Array(n * D);
  let prev = new Float64Array(D);
  let cur = new Float64Array(D);
  const clampBin = (t) => Math.min(refSig.length, Math.max(0, Math.round(t / BIN)));
  // A long note (e.g. translator credits over the opening song) isn't dialogue and would pull its neighbours off.
  const lineScore = (c, k) => {
    if (c.end - c.start > 15) return 0;
    const off = offset + (k - R) * BIN;
    const s = Math.min(refSig.length, Math.max(0, Math.floor((c.start * ratio + off) / BIN)));
    const e = Math.min(refSig.length, Math.max(s, Math.ceil((c.end * ratio + off) / BIN)));
    return pre[e] - pre[s];
  };
  for (let k = 0; k < D; k++) prev[k] = lineScore(cues[0], k);
  const prefVal = new Float64Array(D);
  const prefIdx = new Int32Array(D);
  const suffVal = new Float64Array(D);
  const suffIdx = new Int32Array(D);
  for (let i = 1; i < n; i++) {
    const prevEnd = cues[i - 1].end * ratio;
    const curStart = cues[i].start * ratio;
    const gapBins = Math.floor((curStart - prevEnd) / BIN);
    prefVal[0] = prev[0];
    prefIdx[0] = 0;
    for (let j = 1; j < D; j++) {
      if (prev[j] > prefVal[j - 1]) { prefVal[j] = prev[j]; prefIdx[j] = j; }
      else { prefVal[j] = prefVal[j - 1]; prefIdx[j] = prefIdx[j - 1]; }
    }
    for (let j = D - 1; j >= 0; j--) {
      const v = prev[j] - posPre[clampBin(prevEnd + offset + (j - R) * BIN)];
      if (j === D - 1 || v > suffVal[j + 1]) { suffVal[j] = v; suffIdx[j] = j; }
      else { suffVal[j] = suffVal[j + 1]; suffIdx[j] = suffIdx[j + 1]; }
    }
    for (let k = 0; k < D; k++) {
      let best = prev[k];
      let bk = k;
      const split = k + gapBins;
      if (split >= 0) {
        const idx = Math.min(D - 1, split);
        const v = prefVal[idx] - penalty;
        if (v > best) { best = v; bk = prefIdx[idx]; }
      }
      if (split + 1 < D) {
        const idx = Math.max(0, split + 1);
        const v = suffVal[idx] + posPre[clampBin(curStart + offset + (k - R) * BIN)] - penalty;
        if (v > best) { best = v; bk = suffIdx[idx]; }
      }
      cur[k] = best + lineScore(cues[i], k);
      back[i * D + k] = bk;
    }
    [prev, cur] = [cur, prev];
  }
  let k = 0;
  for (let j = 1; j < D; j++) if (prev[j] > prev[k] || (prev[j] === prev[k] && Math.abs(j - R) < Math.abs(k - R))) k = j;
  const offs = new Array(n);
  for (let i = n - 1; i >= 0; i--) { offs[i] = offset + (k - R) * BIN; if (i) k = back[i * D + k]; }
  keepEvidence(refSig, cues, offs, ratio);
  keepOrder(cues, offs, ratio);
  keepCut(refSig, cues, offs, ratio);
  keepLineFit(cues, offs, ratio, starts);
  const cut = insertedRuns(cues, offs, ratio);
  const out = cues.map((c, i) => (cut.has(i) ? { ...c, start: -1, end: -0.5 } : { ...c, start: c.start * ratio + offs[i], end: c.end * ratio + offs[i] }));
  for (let i = 1, p = out[0].end > 0 ? 0 : -1; i < out.length; i++) {
    if (out[i].end <= 0) continue;
    if (p >= 0) {
      if (out[i].start < out[p].start) out[i].start = out[p].start;
      if (out[p].end > out[i].start && out[i].start - out[p].start >= 0.3) out[p].end = out[i].start;
    }
    if (out[i].end < out[i].start + 0.3) out[i].end = out[i].start + 0.3;
    p = i;
  }
  const offsets = [];
  offs.forEach((o, i) => { if (!i || Math.abs(o - offs[i - 1]) > 1e-9) offsets.push([Number(cues[i].start.toFixed(1)), Number(o.toFixed(1))]); });
  return { cues: out, offsets };
}

// A subtitle made for a longer cut (e.g. a TV special with extra segments) has stretches the video
// doesn't contain. Such a run lands on top of the lines after it with its own offset and with the
// offset before it, so it belongs nowhere in this video; its line indexes are returned to be dropped.
export function insertedRuns(cues, offs, ratio = 1, { maxSpan = 180 } = {}) {
  const at = (i, o, key = 'start') => cues[i][key] * ratio + o;
  const drop = new Set();
  for (let i = 1; i < cues.length; i++) {
    if (offs[i] === offs[i - 1]) continue;
    let j = i;
    while (j + 1 < cues.length && offs[j + 1] === offs[i]) j++;
    if (j + 1 < cues.length && cues[j].end - cues[i].start <= maxSpan) {
      const next = at(j + 1, offs[j + 1]);
      if (at(j, offs[i], 'end') > next + 1 && at(i, offs[i - 1]) > next + 1) for (let m = i; m <= j; m++) drop.add(m);
    }
    i = j;
  }
  // After a jump back, lines that would land before the last kept line are extra too.
  for (let i = 0, last = -1; i < cues.length; i++) {
    if (drop.has(i)) continue;
    if (last >= 0 && offs[i] < offs[last] - 5 && at(i, offs[i]) < at(last, offs[last])) { drop.add(i); continue; }
    last = i;
  }
  return drop;
}

// A file holding several episodes back to back: an offset run whose lines mostly fall past the
// end of this video carries the next episode, which would otherwise sit on this one's ending.
export function keepEpisode(cues, aligned, offsets, duration) {
  if (!offsets?.length || !duration) return aligned;
  const run = (t) => {
    let k = 0;
    while (k + 1 < offsets.length && t >= offsets[k + 1][0] - 0.05) k++;
    return k;
  };
  const inside = offsets.map(() => 0);
  const past = offsets.map(() => 0);
  const of = cues.map((c, i) => {
    const k = run(c.start);
    if (aligned[i].start >= duration) past[k]++;
    else if (aligned[i].end > 0) inside[k]++;
    return k;
  });
  const keep = offsets.map((_, k) => past[k] <= inside[k]);
  // A run that only nudges the offset of a kept one still carries this episode (e.g. a double-length special).
  for (let k = 1; k < offsets.length; k++) if (!keep[k] && keep[k - 1] && Math.abs(offsets[k][1] - offsets[k - 1][1]) < 5) keep[k] = true;
  return aligned.filter((_, i) => keep[of[i]]);
}

// The stretch of a multi-episode file that a (weak) whole-file fit puts on this video, with some margin.
export function episodePart(cues, ratio, offset, duration, margin = 60) {
  return cues.filter((c) => c.start * ratio + offset > -margin && c.start * ratio + offset < duration + margin);
}

// The next episode can also follow with the same offset and land on this one's credits and preview.
// Snapped lines start exactly on a reference line; a long run near the end that starts on none begins it.
export function dropNextEpisode(ref, cues, duration, { minRun = 8, tail = 0.8, tol = 0.05 } = {}) {
  if (ref.kind === 'audio' || !ref.speech?.length || !duration) return cues;
  const starts = ref.speech.map(([a]) => a).sort((a, b) => a - b);
  const onLine = (t) => {
    let lo = 0;
    let hi = starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (starts[mid] < t) lo = mid + 1; else hi = mid;
    }
    return [lo - 1, lo].some((k) => k >= 0 && Math.abs(starts[k] - t) <= tol);
  };
  const read = (t) => !ref.windows?.length || ref.windows.some(([a, b]) => t >= a && t <= b);
  let first = -1;
  let run = 0;
  for (let i = 0; i < cues.length; i++) {
    if (!read(cues[i].start)) continue;
    if (onLine(cues[i].start)) { run = 0; continue; }
    if (!run++) first = i;
    if (run >= minRun && cues[first].start >= duration * tail) return cues.slice(0, first);
  }
  return cues;
}

// A run that switches offset without landing on reference speech of its own (e.g. song lyrics
// the reference doesn't subtitle, moved off "silence" or onto speech the previous line already
// covers) has no evidence for the switch, so it keeps the previous line's offset.
export function keepEvidence(refSig, cues, offs, ratio = 1, minBins = 10) {
  const bin = (t) => Math.min(refSig.length, Math.max(0, Math.round(t / BIN)));
  for (let i = 1; i < cues.length; i++) {
    if (offs[i] === offs[i - 1]) continue;
    let j = i;
    while (j + 1 < cues.length && offs[j + 1] === offs[i]) j++;
    const from = bin(cues[i - 1].end * ratio + offs[i - 1]);
    let fresh = 0;
    for (let m = i; m <= j; m++) {
      const e = bin(cues[m].end * ratio + offs[m]);
      for (let k = Math.max(from, bin(cues[m].start * ratio + offs[m])); k < e; k++) if (refSig[k] > 0) fresh++;
    }
    if (fresh < minBins) for (let m = i; m <= j; m++) offs[m] = offs[i - 1];
    i = j;
  }
}

// Song lyrics the reference doesn't subtitle can fit a stretch of dialogue by line density alone
// (e.g. an opening song pulled onto a cold open the translation lacks). Lines of a real cut start
// on the reference's lines; a run that jumps without doing so keeps a neighbour's offset if it fits there.
export function keepLineFit(cues, offs, ratio = 1, starts = null, { jump = 5, tol = 1, minFit = 0.5 } = {}) {
  if (!starts?.length) return;
  const s = [...starts].sort((a, b) => a - b);
  const near = (t) => {
    let lo = 0;
    let hi = s.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (s[mid] < t) lo = mid + 1; else hi = mid;
    }
    return Math.min(Math.abs(s[lo] - t), lo ? Math.abs(s[lo - 1] - t) : Infinity);
  };
  const at = (i, o, key = 'start') => cues[i][key] * ratio + o;
  const runs = [];
  for (let i = 0; i < cues.length; i++) {
    let j = i;
    while (j + 1 < cues.length && offs[j + 1] === offs[i]) j++;
    runs.push([i, j]);
    i = j;
  }
  for (let r = 0; r < runs.length; r++) {
    const [i, j] = runs[r];
    const o = offs[i];
    const around = [runs[r - 1], runs[r + 1]].filter(Boolean).map(([a]) => offs[a]);
    if (!around.length || around.some((x) => Math.abs(x - o) <= jump)) continue;
    let fit = 0;
    for (let m = i; m <= j; m++) if (near(at(m, o)) <= tol) fit++;
    const lo = i ? at(i - 1, offs[i - 1], 'end') - 0.2 : 0;
    const hi = j + 1 < cues.length ? at(j + 1, offs[j + 1]) + 0.2 : Infinity;
    // Landing on top of the neighbours' lines (dense dialogue fits anything) needs the jump even less.
    const clash = at(i, o) < lo - 1 || at(j, o, 'end') > hi + 1;
    if (!clash && fit >= minFit * (j - i + 1)) continue;
    const o2 = around.find((x) => at(i, x) >= lo && at(j, x, 'end') <= hi);
    if (o2 !== undefined) for (let m = i; m <= j; m++) offs[m] = o2;
  }
}

// A run of lines can jump back onto earlier speech when the reference has no line for it
// (e.g. a flashback the file's own subtitle skips). If the run fits in the gap between its
// neighbours with a neighbour's offset, use that instead of squashing it onto earlier lines.
export function keepOrder(cues, offs, ratio = 1) {
  const at = (i, o, key = 'start') => cues[i][key] * ratio + o;
  for (let i = 1; i < cues.length; i++) {
    if (at(i, offs[i]) >= at(i - 1, offs[i - 1])) continue;
    let j = i;
    while (j + 1 < cues.length && offs[j + 1] === offs[i]) j++;
    // Only an excursion: the lines around the run agree on one offset (a real cut doesn't return).
    if (j + 1 < cues.length && Math.abs(offs[j + 1] - offs[i - 1]) <= 0.5) {
      const o = offs[i - 1];
      if (at(i, o) >= at(i - 1, o, 'end') - 0.2 && at(j, o, 'end') <= at(j + 1, offs[j + 1]) + 0.2) for (let m = i; m <= j; m++) offs[m] = o;
    }
    i = j;
  }
}

// A cut moves the timeline back for good. Lines just before it can fit the old offset by
// chance (similar spacing) and then sit on top of the lines after the cut, which get squashed.
// Those lines take the post-cut offset when the reference supports them there as well.
export function keepCut(refSig, cues, offs, ratio = 1) {
  const at = (i, o, key = 'start') => cues[i][key] * ratio + o;
  const hits = (i, o) => {
    const s = Math.max(0, Math.floor(at(i, o) / BIN));
    const e = Math.min(refSig.length, Math.ceil(at(i, o, 'end') / BIN));
    let n = 0;
    for (let k = s; k < e; k++) if (refSig[k] > 0) n++;
    return n;
  };
  for (let i = 1; i < cues.length; i++) {
    if (offs[i] >= offs[i - 1] - 0.5) continue;
    let j = i;
    while (j + 1 < cues.length && offs[j + 1] === offs[i]) j++;
    if (j + 1 < cues.length && Math.abs(offs[j + 1] - offs[i - 1]) <= 0.5) { i = j; continue; }
    const o = offs[i];
    let limit = at(i, o);
    let m = i - 1;
    // Lines after the cut that start under the line before it would be squashed otherwise.
    let gain = 0;
    for (let k = i; k <= j && at(k, o) < at(i - 1, offs[i - 1], 'end'); k++) gain += hits(k, o);
    for (; m >= 0 && at(m, offs[m], 'end') > limit + 0.2; m--) {
      const now = hits(m, offs[m]), then = hits(m, o);
      if (offs[m] <= o + 0.5 || then < 0.5 * now) { m = -2; break; }
      gain += then - now;
      limit = at(m, o);
    }
    // Only when every colliding line fits after the cut and the earlier lines stay clear of them.
    if (m > -2 && gain >= 0) for (let k = m + 1; k < i; k++) offs[k] = o;
    i = j;
  }
}

// Lines whose start is not near any reference line start, grouped into runs; a run of
// several such lines means a stretch that is still out of sync.
export function driftReport(ref, cues, { tol = 1, minRun = 3 } = {}) {
  const starts = ref.speech.map(([s]) => s).sort((a, b) => a - b);
  const known = (t) => ref.windows.some(([a, b]) => t >= a && t <= b);
  const near = (t) => {
    let lo = 0, hi = starts.length - 1;
    while (lo < hi) { const m = (lo + hi) >> 1; if (starts[m] < t) lo = m + 1; else hi = m; }
    return Math.min(Math.abs(starts[lo] - t), lo ? Math.abs(starts[lo - 1] - t) : Infinity);
  };
  let checked = 0, good = 0;
  const runs = [];
  let run = [];
  for (const c of cues) {
    if (!known(c.start)) continue;
    checked++;
    if (near(c.start) <= tol) { good++; if (run.length >= minRun) runs.push([run[0], run.at(-1)]); run = []; } else run.push(c.start);
  }
  if (run.length >= minRun) runs.push([run[0], run.at(-1)]);
  return { matched: checked ? good / checked : null, drift: runs.map(([a, b]) => [Number(a.toFixed(1)), Number(b.toFixed(1))]) };
}

const ONSET = 0.5;

// Translations often merge or stretch lines, which blurs interval overlap. Matching only
// where lines start is insensitive to line length, so it is tried when overlap fails.
function onsetSync(ref, cues, opts = {}) {
  const ref2 = { ...ref, speech: ref.speech.map(([s]) => [s, s + ONSET]) };
  const cues2 = cues.map((c) => ({ ...c, end: c.start + ONSET }));
  const g = globalAlign(ref2, cues2, opts);
  if (g.z < 6) return { g, cues: null };
  const { cues: r2, offsets } = refineLines(g.refSig, cues2, g.ratio, g.offset, { penalty: 30 });
  const out = cues.map((c, i) => ({ ...c, start: r2[i].start, end: r2[i].start + (c.end - c.start) * g.ratio }));
  for (let i = 1; i < out.length; i++) if (out[i].end < out[i].start + 0.3) out[i].end = out[i].start + 0.3;
  return { g, cues: out, offsets };
}

// Share of the reference's spoken time that has a subtitle line on screen.
export function coverage(ref, cues) {
  const known = (t) => ref.windows.some(([a, b]) => t >= a && t <= b);
  const speech = ref.speech.filter(([s]) => known(s));
  const total = speech.reduce((n, [s, e]) => n + e - s, 0);
  if (!total) return null;
  const lines = [...cues].sort((a, b) => a.start - b.start);
  let hit = 0;
  for (const [s, e] of speech) {
    for (const c of lines) {
      if (c.start >= e) break;
      hit += Math.max(0, Math.min(e, c.end) - Math.max(s, c.start));
    }
  }
  return Math.min(1, hit / total);
}


// A translator's own line timing is often sloppy: lines land a little early or late at random,
// which no offset can fix. Aligned against the file's own text track, each line is moved onto
// the reference line it clearly belongs to; lines without one (lyrics, split/merged lines) stay.
export function snapLines(ref, cues, { tol = 1, ambiguity = 0.3 } = {}) {
  if (ref.kind === 'audio' || !ref.speech?.length || !cues.length) return { cues, snapped: 0 };
  const lines = [...ref.speech].sort((a, b) => a[0] - b[0]);
  const nearest = (key, t) => {
    let lo = 0;
    let hi = lines.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (lines[mid][key] < t) lo = mid + 1; else hi = mid;
    }
    return lo > 0 && Math.abs(lines[lo - 1][key] - t) < Math.abs(lines[lo][key] - t) ? lo - 1 : lo;
  };
  // Each reference line start goes to the one cue that is clearly nearest to it.
  const claim = new Map();
  cues.forEach((c, i) => {
    const j = nearest(0, c.start);
    const d = Math.abs(lines[j][0] - c.start);
    if (d > tol) return;
    const rival = Math.min(...[j - 1, j + 1].filter((k) => lines[k]).map((k) => Math.abs(lines[k][0] - c.start)));
    if (rival - d < ambiguity) return;
    const prev = claim.get(j);
    if (!prev || prev.d > d) claim.set(j, { i, d });
  });
  const startOf = new Map([...claim].map(([j, { i }]) => [i, lines[j][0]]));
  const out = cues.map((c) => ({ ...c }));
  let snapped = 0;
  for (let i = 0; i < out.length; i++) {
    const c = out[i];
    const start = startOf.has(i) ? startOf.get(i) : c.start;
    const j = nearest(1, c.end);
    const refEnd = lines[j][1];
    const before = out[i - 1];
    const after = out[i + 1];
    let end = Math.abs(refEnd - c.end) <= tol && refEnd >= start + 0.3 && lines[j][0] < c.end ? refEnd : c.end;
    // A split translation's first half must not grow under its second half.
    if (after && end > after.start + 0.05 && c.end <= after.start + 0.05) end = c.end;
    if (start === c.start && end === c.end) continue;
    // Never reorder lines or push one under its neighbour.
    if (before && start < before.start) continue;
    if (before && start < before.end - 0.05 && c.start >= before.end - 0.05) continue;
    if (end - start < 0.3) continue;
    c.start = start;
    c.end = end;
    snapped++;
  }
  return { cues: out, snapped };
}

export function syncCues(ref, cues, opts = {}) {
  if (!cues.length || !ref.speech.length) return { cues, confident: false };
  const g = globalAlign(ref, cues, opts);
  const starts = ref.kind === 'audio' ? null : ref.speech.map(([a]) => a);
  if (g.z >= 6) {
    const { cues: refined, offsets } = refineLines(g.refSig, cues, g.ratio, g.offset, { range: opts.lineRange ?? 90, starts });
    const s = snapLines(ref, refined);
    return { cues: s.cues, confident: true, method: 'overlap', offsets, snapped: s.snapped, ...strip(g) };
  }
  const o = onsetSync(ref, cues, opts);
  if (o.cues) {
    const s = snapLines(ref, o.cues);
    return { cues: s.cues, confident: true, method: 'onset', offsets: o.offsets, snapped: s.snapped, ...strip(o.g) };
  }
  // A text track of the file itself is precise: a weaker peak still counts if most lines then land on its lines.
  if (ref.kind !== 'audio' && g.z >= 4.5) {
    const { cues: refined, offsets } = refineLines(g.refSig, cues, g.ratio, g.offset, { range: opts.lineRange ?? 90, starts });
    const s = snapLines(ref, refined);
    if (driftReport(ref, s.cues).matched >= 0.75) return { cues: s.cues, confident: true, method: 'checked', offsets, snapped: s.snapped, ...strip(g) };
  }
  return { cues, confident: false, ...strip(g.z >= o.g.z ? g : o.g) };
}

function strip(g) {
  return { ratio: g.ratio, offset: g.offset, z: g.z, score: g.score, baseline: g.baseline };
}
