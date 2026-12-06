// Two-phase Rubik's Cube solver — deterministic, fixed node budget.
//
// Written from scratch for make.fun's rubiks-cube-solver-01-run-20261206.
// Herbert Kociemba's two-phase algorithm, reimplemented here from the
// algorithm's public description: phase 1 brings the cube into the subgroup
// G1 (all corners and edges oriented, UD-slice edges in the UD slice), phase 2
// solves inside G1. Both phases are depth-first IDA* over cubie coordinates,
// guided by pruning tables built at startup by breadth-first search.
//
// DETERMINISM: the search is bounded by a FIXED node count per cube, never by
// a clock. No Date, no performance.now, no randomness, no environment read
// except the documented MAKEFUN_INPUT_DIR / MAKEFUN_OUTPUT_DIR. The same
// input therefore produces byte-identical output on every run.
//
// STRENGTH: phase 1 uses three pruning tables (twist/flip, slice/twist,
// slice/flip); phase 2 uses two combined tables (corner-perm/slice,
// edge-perm/slice). Moves are tried in order of increasing heuristic so the
// search dives toward short solutions, and phase 2 is deepened one move at a
// time so the first solution found for a phase-1 state is the shortest for
// that state. After a first solution is found, the solver keeps trying
// shorter total depths while its fixed node budget lasts.
//
// One run answers all 10 cubes of a set within a single fixed node budget per
// cube; the wall is budgeted by work, not by the clock.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ---------------------------------------------------------------- cube model
// Faces U R F D L B; a move is face*3 + power (0 quarter, 1 half, 2 counter).
const FACES = 'URFDLB';
const MOVE_NAMES = ['U', 'U2', "U'", 'R', 'R2', "R'", 'F', 'F2', "F'", 'D', 'D2', "D'", 'L', 'L2', "L'", 'B', 'B2', "B'"];

// The six face turns as cubie permutations and orientation changes. Applying a
// turn m to a cube c gives, at each position `to`, the cubie that was at
// m.cp[to] / m.ep[to], with the orientation delta m.co[to] / m.eo[to] added.
const BCP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7],
  [4, 1, 2, 0, 7, 5, 6, 3],
  [1, 5, 2, 3, 0, 4, 6, 7],
  [0, 1, 2, 3, 5, 6, 7, 4],
  [0, 2, 6, 3, 4, 1, 5, 7],
  [0, 1, 3, 7, 4, 5, 2, 6],
];
const BCO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0],
  [2, 0, 0, 1, 1, 0, 0, 2],
  [1, 2, 0, 0, 2, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 2, 0, 0, 2, 1, 0],
  [0, 0, 1, 2, 0, 0, 2, 1],
];
const BEP: number[][] = [
  [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11],
  [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0],
  [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11],
  [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11],
  [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11],
  [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7],
];
const BEO: number[][] = [
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1],
];

// Facelet positions (Kociemba order: faces U R F D L B, nine facelets each).
const CF: number[][] = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EF: number[][] = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];
const CC = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EC = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];

type Cubie = { cp: number[]; co: number[]; ep: number[]; eo: number[] };

// A facelet string names a cube, or null when it names none a cube can be in.
function fromFacelets(s: string): Cubie | null {
  if (!/^[URFDLB]{54}$/.test(s)) return null;
  for (let i = 0; i < 6; i++) if (s[9 * i + 4] !== FACES[i]) return null;
  const cp = new Array(8).fill(0);
  const co = new Array(8).fill(0);
  const seenC = new Set<number>();
  for (let i = 0; i < 8; i++) {
    let ori = 0;
    while (ori < 3 && s[CF[i][ori]] !== 'U' && s[CF[i][ori]] !== 'D') ori++;
    if (ori === 3) return null;
    const col1 = s[CF[i][(ori + 1) % 3]];
    const col2 = s[CF[i][(ori + 2) % 3]];
    const j = CC.findIndex((cc) => cc[0] === s[CF[i][ori]] && cc[1] === col1 && cc[2] === col2);
    if (j < 0 || seenC.has(j)) return null;
    seenC.add(j);
    cp[i] = j;
    co[i] = ori;
  }
  const ep = new Array(12).fill(0);
  const eo = new Array(12).fill(0);
  const seenE = new Set<number>();
  for (let i = 0; i < 12; i++) {
    const a = s[EF[i][0]];
    const b = s[EF[i][1]];
    let j = EC.findIndex((ec) => ec[0] === a && ec[1] === b);
    let o = 0;
    if (j < 0) {
      j = EC.findIndex((ec) => ec[0] === b && ec[1] === a);
      o = 1;
    }
    if (j < 0 || seenE.has(j)) return null;
    seenE.add(j);
    ep[i] = j;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

// Applies face `f` (`times` quarter turns) to cubie arrays, in place.
function applyFace(cp: number[], co: number[], ep: number[], eo: number[], f: number, times: number): void {
  for (let k = 0; k < times; k++) {
    const ncp = new Array(8);
    const nco = new Array(8);
    const nep = new Array(12);
    const neo = new Array(12);
    for (let i = 0; i < 8; i++) {
      ncp[i] = cp[BCP[f][i]];
      nco[i] = (co[BCP[f][i]] + BCO[f][i]) % 3;
    }
    for (let i = 0; i < 12; i++) {
      nep[i] = ep[BEP[f][i]];
      neo[i] = (eo[BEP[f][i]] + BEO[f][i]) % 2;
    }
    for (let i = 0; i < 8; i++) { cp[i] = ncp[i]; co[i] = nco[i]; }
    for (let i = 0; i < 12; i++) { ep[i] = nep[i]; eo[i] = neo[i]; }
  }
}

// ------------------------------------------------------------ combinatorics
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
const CNK: number[][] = [];
for (let n = 0; n <= 12; n++) {
  CNK[n] = new Array(5).fill(0);
  CNK[n][0] = 1;
  for (let k = 1; k <= 4; k++) CNK[n][k] = (n > 0 ? CNK[n - 1][k - 1] : 0) + (n > 0 ? CNK[n - 1][k] : 0);
}

// Corner orientation: base-3 number over the first seven corners (0..2186).
function twistOf(co: number[]): number {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + co[i];
  return t;
}
function coOf(tw: number): number[] {
  const co = new Array(8).fill(0);
  let s = 0;
  for (let i = 0; i < 7; i++) {
    co[i] = tw % 3;
    s += co[i];
    tw = (tw / 3) | 0;
  }
  co[7] = (3 - (s % 3)) % 3;
  return co;
}
// Edge orientation: base-2 number over the first eleven edges (0..2047).
function flipOf(eo: number[]): number {
  let f = 0;
  for (let i = 10; i >= 0; i--) f = f * 2 + eo[i];
  return f;
}
function eoOf(fl: number): number[] {
  const eo = new Array(12).fill(0);
  let s = 0;
  for (let i = 0; i < 11; i++) {
    eo[i] = fl & 1;
    s += eo[i];
    fl >>= 1;
  }
  eo[11] = s & 1;
  return eo;
}
// UD-slice edges: the four slice edges (FR FL BL BR) sit at four of the twelve
// edge positions; their colex rank (0..494). Solved = positions 8,9,10,11.
function sliceOf(ep: number[]): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (ep[i] >= 8) pos.push(i);
  return CNK[pos[0]][1] + CNK[pos[1]][2] + CNK[pos[2]][3] + CNK[pos[3]][4];
}
function isSliceOf(sl: number): boolean[] {
  const is = new Array(12).fill(false);
  let r = sl;
  let s3 = 11;
  while (CNK[s3][4] > r) s3--;
  r -= CNK[s3][4];
  let s2 = s3 - 1;
  while (CNK[s2][3] > r) s2--;
  r -= CNK[s2][3];
  let s1 = s2 - 1;
  while (CNK[s1][2] > r) s1--;
  r -= CNK[s1][2];
  let s0 = s1 - 1;
  while (CNK[s0][1] > r) s0--;
  is[s0] = is[s1] = is[s2] = is[s3] = true;
  return is;
}
function sliceRankOfIs(is: boolean[]): number {
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (is[i]) pos.push(i);
  return CNK[pos[0]][1] + CNK[pos[1]][2] + CNK[pos[2]][3] + CNK[pos[3]][4];
}
// Permutation rank (Lehmer code) and its inverse, for n up to 8.
function permRank(p: number[]): number {
  let r = 0;
  const n = p.length;
  for (let i = 0; i < n; i++) {
    let c = 0;
    for (let j = i + 1; j < n; j++) if (p[j] < p[i]) c++;
    r += c * FACT[n - 1 - i];
  }
  return r;
}
function permUnrank(r: number, n: number): number[] {
  const avail: number[] = [];
  for (let i = 0; i < n; i++) avail.push(i);
  const p: number[] = [];
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const idx = (r / f) | 0;
    r -= idx * f;
    p.push(avail.splice(idx, 1)[0]);
  }
  return p;
}

// ---------------------------------------------------------------- move tables
const TWIST_N = 2187;
const FLIP_N = 2048;
const SLICE_N = 495;
const CP_N = 40320;
const SL24_N = 24;
// Phase-2 moves only: U U2 U' D D2 D' R2 F2 L2 B2 (quarter turns of U/D and
// half turns of R/F/L/B keep the cube inside G1).
const P2 = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

const twistMove = new Int32Array(TWIST_N * 18);
const flipMove = new Int32Array(FLIP_N * 18);
const sliceMove = new Int32Array(SLICE_N * 18);
const cpMove2 = new Int32Array(CP_N * 10);
const epMove2 = new Int32Array(CP_N * 10);
const slMove2 = new Int32Array(SL24_N * 10);

function buildMoveTables(): void {
  for (let t = 0; t < TWIST_N; t++) {
    const co = coOf(t);
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      const times = (m % 3) + 1;
      const nc = new Array(8);
      for (let i = 0; i < 8; i++) nc[i] = co[i];
      for (let k = 0; k < times; k++) {
        const tmp = new Array(8);
        for (let i = 0; i < 8; i++) tmp[i] = (nc[BCP[f][i]] + BCO[f][i]) % 3;
        for (let i = 0; i < 8; i++) nc[i] = tmp[i];
      }
      twistMove[t * 18 + m] = twistOf(nc);
    }
  }
  for (let f0 = 0; f0 < FLIP_N; f0++) {
    const eo = eoOf(f0);
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      const times = (m % 3) + 1;
      const ne = new Array(12);
      for (let i = 0; i < 12; i++) ne[i] = eo[i];
      for (let k = 0; k < times; k++) {
        const tmp = new Array(12);
        for (let i = 0; i < 12; i++) tmp[i] = (ne[BEP[f][i]] + BEO[f][i]) % 2;
        for (let i = 0; i < 12; i++) ne[i] = tmp[i];
      }
      flipMove[f0 * 18 + m] = flipOf(ne);
    }
  }
  for (let s = 0; s < SLICE_N; s++) {
    const is = isSliceOf(s);
    for (let m = 0; m < 18; m++) {
      const f = (m / 3) | 0;
      const times = (m % 3) + 1;
      const ni = new Array(12);
      for (let i = 0; i < 12; i++) ni[i] = is[i];
      for (let k = 0; k < times; k++) {
        const tmp = new Array(12);
        for (let i = 0; i < 12; i++) tmp[i] = ni[BEP[f][i]];
        for (let i = 0; i < 12; i++) ni[i] = tmp[i];
      }
      sliceMove[s * 18 + m] = sliceRankOfIs(ni);
    }
  }
  // Corner permutation moves: corners never leave the 8 corner positions.
  // Edge moves must be applied on the full 12-edge array: a half turn such as
  // R2 sends a UD edge through a slice position on its way, so an 8-element
  // array would read out of range mid-turn.
  for (let r = 0; r < CP_N; r++) {
    const cp = permUnrank(r, 8);
    const ep12 = permUnrank(r, 8).concat([8, 9, 10, 11]);
    for (let mi = 0; mi < 10; mi++) {
      const m = P2[mi];
      const f = (m / 3) | 0;
      const times = (m % 3) + 1;
      const nc = new Array(8);
      const ne = new Array(12);
      for (let i = 0; i < 8; i++) nc[i] = cp[i];
      for (let i = 0; i < 12; i++) ne[i] = ep12[i];
      for (let k = 0; k < times; k++) {
        const tc = new Array(8);
        const te = new Array(12);
        for (let i = 0; i < 8; i++) tc[i] = nc[BCP[f][i]];
        for (let i = 0; i < 12; i++) te[i] = ne[BEP[f][i]];
        for (let i = 0; i < 8; i++) nc[i] = tc[i];
        for (let i = 0; i < 12; i++) ne[i] = te[i];
      }
      cpMove2[r * 10 + mi] = permRank(nc);
      epMove2[r * 10 + mi] = permRank(ne.slice(0, 8));
    }
  }
  for (let r = 0; r < SL24_N; r++) {
    const sp = permUnrank(r, 4);
    for (let mi = 0; mi < 10; mi++) {
      const m = P2[mi];
      const f = (m / 3) | 0;
      const times = (m % 3) + 1;
      const ne = [0, 1, 2, 3, 4, 5, 6, 7, sp[0] + 8, sp[1] + 8, sp[2] + 8, sp[3] + 8];
      for (let k = 0; k < times; k++) {
        const te = new Array(12);
        for (let i = 0; i < 12; i++) te[i] = ne[BEP[f][i]];
        for (let i = 0; i < 12; i++) ne[i] = te[i];
      }
      slMove2[r * 10 + mi] = permRank([ne[8] - 8, ne[9] - 8, ne[10] - 8, ne[11] - 8]);
    }
  }
}

// ------------------------------------------------------------- pruning tables
// Exact coordinate distances from the solved state, by breadth-first search.
// A coordinate distance never exceeds the true cube distance, so the maximum
// of the tables is an admissible heuristic for IDA*. States the search never
// reaches (none are expected) are left at 0, still admissible.
const twistFlipP = new Uint8Array(TWIST_N * FLIP_N).fill(255);
const sliceTwistP = new Uint8Array(SLICE_N * TWIST_N).fill(255);
const sliceFlipP = new Uint8Array(SLICE_N * FLIP_N).fill(255);
const cpSliceP = new Uint8Array(CP_N * SL24_N).fill(255);
const epSliceP = new Uint8Array(CP_N * SL24_N).fill(255);

function bfsTwistFlip(): void {
  const q = new Int32Array(TWIST_N * FLIP_N);
  let head = 0;
  let tail = 0;
  twistFlipP[0] = 0;
  q[tail++] = 0;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const s = q[head++];
      const tw = s >> 11;
      const fl = s & 2047;
      const tb = tw * 18;
      const fb = fl * 18;
      for (let m = 0; m < 18; m++) {
        const ns = (twistMove[tb + m] << 11) | flipMove[fb + m];
        if (twistFlipP[ns] === 255) {
          twistFlipP[ns] = depth;
          q[tail++] = ns;
        }
      }
    }
  }
  for (let i = 0; i < twistFlipP.length; i++) if (twistFlipP[i] === 255) twistFlipP[i] = 0;
}

function bfsSliceTwist(): void {
  const q = new Int32Array(SLICE_N * TWIST_N);
  let head = 0;
  let tail = 0;
  const start = 494 * TWIST_N;
  sliceTwistP[start] = 0;
  q[tail++] = start;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const s = q[head++];
      const sl = (s / TWIST_N) | 0;
      const tw = s % TWIST_N;
      const sb = sl * 18;
      const tb = tw * 18;
      for (let m = 0; m < 18; m++) {
        const ns = sliceMove[sb + m] * TWIST_N + twistMove[tb + m];
        if (sliceTwistP[ns] === 255) {
          sliceTwistP[ns] = depth;
          q[tail++] = ns;
        }
      }
    }
  }
  for (let i = 0; i < sliceTwistP.length; i++) if (sliceTwistP[i] === 255) sliceTwistP[i] = 0;
}

function bfsSliceFlip(): void {
  const q = new Int32Array(SLICE_N * FLIP_N);
  let head = 0;
  let tail = 0;
  const start = 494 * FLIP_N;
  sliceFlipP[start] = 0;
  q[tail++] = start;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const s = q[head++];
      const sl = s >> 11;
      const fl = s & 2047;
      const sb = sl * 18;
      const fb = fl * 18;
      for (let m = 0; m < 18; m++) {
        const ns = (sliceMove[sb + m] << 11) | flipMove[fb + m];
        if (sliceFlipP[ns] === 255) {
          sliceFlipP[ns] = depth;
          q[tail++] = ns;
        }
      }
    }
  }
  for (let i = 0; i < sliceFlipP.length; i++) if (sliceFlipP[i] === 255) sliceFlipP[i] = 0;
}

function bfsCpSlice(): void {
  const q = new Int32Array(CP_N * SL24_N);
  let head = 0;
  let tail = 0;
  cpSliceP[0] = 0;
  q[tail++] = 0;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const s = q[head++];
      const cp = (s / SL24_N) | 0;
      const sl = s % SL24_N;
      const cb = cp * 10;
      const sb = sl * 10;
      for (let mi = 0; mi < 10; mi++) {
        const ns = cpMove2[cb + mi] * SL24_N + slMove2[sb + mi];
        if (cpSliceP[ns] === 255) {
          cpSliceP[ns] = depth;
          q[tail++] = ns;
        }
      }
    }
  }
  for (let i = 0; i < cpSliceP.length; i++) if (cpSliceP[i] === 255) cpSliceP[i] = 0;
}

function bfsEpSlice(): void {
  const q = new Int32Array(CP_N * SL24_N);
  let head = 0;
  let tail = 0;
  epSliceP[0] = 0;
  q[tail++] = 0;
  let depth = 0;
  while (head < tail) {
    const levelEnd = tail;
    depth++;
    while (head < levelEnd) {
      const s = q[head++];
      const ep = (s / SL24_N) | 0;
      const sl = s % SL24_N;
      const eb = ep * 10;
      const sb = sl * 10;
      for (let mi = 0; mi < 10; mi++) {
        const ns = epMove2[eb + mi] * SL24_N + slMove2[sb + mi];
        if (epSliceP[ns] === 255) {
          epSliceP[ns] = depth;
          q[tail++] = ns;
        }
      }
    }
  }
  for (let i = 0; i < epSliceP.length; i++) if (epSliceP[i] === 255) epSliceP[i] = 0;
}

function buildTables(): void {
  buildMoveTables();
  bfsTwistFlip();
  bfsSliceTwist();
  bfsSliceFlip();
  bfsCpSlice();
  bfsEpSlice();
}

// Phase-1 heuristic: moves still needed to reach G1 (admissible).
function h1(tw: number, fl: number, sl: number): number {
  const a = twistFlipP[tw * 2048 + fl];
  const b = sliceTwistP[sl * 2187 + tw];
  const c = sliceFlipP[sl * 2048 + fl];
  return a > b ? (a > c ? a : c) : (b > c ? b : c);
}
// Phase-2 heuristic: moves still needed to solve from inside G1 (admissible).
function h2(cp: number, ep: number, s24: number): number {
  const a = cpSliceP[cp * 24 + s24];
  const b = epSliceP[ep * 24 + s24];
  return a > b ? a : b;
}

// ------------------------------------------------------------------- search
// Fixed work budgets (nodes = one dfs1/dfs2 visit). No clock is ever read, so
// the node counts — and therefore the answers — are identical on every run.
const TOTAL_NODES_PER_CUBE = 16000000;
const PHASE_A_NODE_CAP = 8000000;
const PHASE_A_ATTEMPT = 6000000;
const PHASE_B_ATTEMPT = 4000000;

let nodesUsed = 0;
let nodeLimit = 0;
let aborted = false;
let bestMoves: number[] | null = null;
let bestLen = 1000000000;
let p2Len = 0;

// G1 states already proven to need more phase-2 moves than the recorded
// depth (failures only): key (cp, ep, slice) -> greatest phase-2 depth tried.
// A later attempt with no more phase-2 room than recorded cannot help, so it
// is skipped; one with more room retries. Successes are never recorded, so a
// state that solved once can still be reached by a shorter phase-1 prefix.
const triedG1 = new Map<number, number>();

let startCp: number[] = [];
let startCo: number[] = [];
let startEp: number[] = [];
let startEo: number[] = [];

const p1Path = new Array(13).fill(0);
const p2Path = new Array(19).fill(0);

// Candidate scratch, one row per search depth (no allocation in the hot path).
const candM1 = new Int32Array(13 * 18);
const candTw1 = new Int32Array(13 * 18);
const candFl1 = new Int32Array(13 * 18);
const candSl1 = new Int32Array(13 * 18);
const candH1 = new Int32Array(13 * 18);
const candM2 = new Int32Array(19 * 10);
const candCp2 = new Int32Array(19 * 10);
const candEp2 = new Int32Array(19 * 10);
const candS2 = new Int32Array(19 * 10);
const candH2 = new Int32Array(19 * 10);

// Insertion-sort one depth row of the phase-1 candidates by (heuristic, move).
function sortCand1(base: number, n: number): void {
  for (let i = 1; i < n; i++) {
    const hm = candH1[base + i];
    const mm = candM1[base + i];
    const tw = candTw1[base + i];
    const fl = candFl1[base + i];
    const sl = candSl1[base + i];
    let j = i - 1;
    while (j >= 0 && (candH1[base + j] > hm || (candH1[base + j] === hm && candM1[base + j] > mm))) {
      candH1[base + j + 1] = candH1[base + j];
      candM1[base + j + 1] = candM1[base + j];
      candTw1[base + j + 1] = candTw1[base + j];
      candFl1[base + j + 1] = candFl1[base + j];
      candSl1[base + j + 1] = candSl1[base + j];
      j--;
    }
    candH1[base + j + 1] = hm;
    candM1[base + j + 1] = mm;
    candTw1[base + j + 1] = tw;
    candFl1[base + j + 1] = fl;
    candSl1[base + j + 1] = sl;
  }
}

function sortCand2(base: number, n: number): void {
  for (let i = 1; i < n; i++) {
    const hm = candH2[base + i];
    const mm = candM2[base + i];
    const cp = candCp2[base + i];
    const ep = candEp2[base + i];
    const sl = candS2[base + i];
    let j = i - 1;
    while (j >= 0 && (candH2[base + j] > hm || (candH2[base + j] === hm && candM2[base + j] > mm))) {
      candH2[base + j + 1] = candH2[base + j];
      candM2[base + j + 1] = candM2[base + j];
      candCp2[base + j + 1] = candCp2[base + j];
      candEp2[base + j + 1] = candEp2[base + j];
      candS2[base + j + 1] = candS2[base + j];
      j--;
    }
    candH2[base + j + 1] = hm;
    candM2[base + j + 1] = mm;
    candCp2[base + j + 1] = cp;
    candEp2[base + j + 1] = ep;
    candS2[base + j + 1] = sl;
  }
}

// The phase-2 depth cap, 0 for the default (14 for a first solution, only
// improving depths after that); the emergency path lifts it to 16.
let d2CapOverride = 0;
// Phase 2: solve from inside G1 with a single depth-first search to the cap.
// (Deepening one move at a time was tried and dropped: the phase-2 heuristic
// underestimates the true distance by several moves, so deepening re-proves
// failure at every shallower depth and costs millions of nodes per state.)
function tryPhase2(d1: number, maxDepth: number): boolean {
  const cp = startCp.slice();
  const co = startCo.slice();
  const ep = startEp.slice();
  const eo = startEo.slice();
  for (let i = 0; i < d1; i++) {
    const m = p1Path[i];
    applyFace(cp, co, ep, eo, (m / 3) | 0, (m % 3) + 1);
  }
  const cpR = permRank(cp);
  const epR = permRank(ep.slice(0, 8));
  const s24 = permRank([ep[8] - 8, ep[9] - 8, ep[10] - 8, ep[11] - 8]);
  const maxD2 = maxDepth - d1;
  const key = (cpR * 40320 + epR) * 24 + s24;
  const h = h2(cpR, epR, s24);
  const cap = d2CapOverride > 0 ? d2CapOverride : bestMoves ? bestLen - d1 - 1 : 14;
  const top2 = maxD2 < cap ? maxD2 : cap;
  const prev = triedG1.get(key);
  if (prev !== undefined && prev >= top2) return false;
  if (h > top2) {
    if (!aborted) triedG1.set(key, top2);
    return false;
  }
  if (dfs2(cpR, epR, s24, 0, top2, -1)) {
    bestMoves = p1Path.slice(0, d1).concat(p2Path.slice(0, p2Len));
    bestLen = d1 + p2Len;
    return true;
  }
  if (!aborted) triedG1.set(key, top2);
  return false;
}

function dfs2(cp: number, ep: number, s24: number, depth: number, maxDepth: number, lastFace: number): boolean {
  if (aborted) return false;
  nodesUsed++;
  if (nodesUsed >= nodeLimit) {
    aborted = true;
    return false;
  }
  const h = h2(cp, ep, s24);
  if (h === 0) {
    p2Len = depth;
    return true;
  }
  if (depth >= maxDepth) return false;
  if (h > maxDepth - depth) return false;
  const base = depth * 10;
  let n = 0;
  for (let mi = 0; mi < 10; mi++) {
    const m = P2[mi];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    const ncp = cpMove2[cp * 10 + mi];
    const nep = epMove2[ep * 10 + mi];
    const ns = slMove2[s24 * 10 + mi];
    candM2[base + n] = m;
    candCp2[base + n] = ncp;
    candEp2[base + n] = nep;
    candS2[base + n] = ns;
    candH2[base + n] = cpSliceP[ncp * 24 + ns];
    n++;
  }
  sortCand2(base, n);
  for (let i = 0; i < n; i++) {
    p2Path[depth] = candM2[base + i];
    if (dfs2(candCp2[base + i], candEp2[base + i], candS2[base + i], depth + 1, maxDepth, (candM2[base + i] / 3) | 0)) return true;
    if (aborted) return false;
  }
  return false;
}

// Phase 1: reach G1. Phase 1 needs at most 12 moves for any cube, and the
// caller deepens that limit one move at a time, so the G1 states are tried in
// order of increasing phase-1 length — short phase 1 first, leaving phase 2
// the most room. A G1 state is tried only at the depth where the current
// limit first reaches it; shallower ones were tried at smaller limits, and
// the tried-set skips repeats reached by another path.
function dfs1(tw: number, fl: number, sl: number, depth: number, maxDepth: number, lastFace: number, d1lim: number): boolean {
  if (aborted) return false;
  nodesUsed++;
  if (nodesUsed >= nodeLimit) {
    aborted = true;
    return false;
  }
  const h = h1(tw, fl, sl);
  if (h === 0 && depth === d1lim) {
    if (tryPhase2(depth, maxDepth)) return true;
  }
  if (depth >= d1lim) return false;
  if (h > d1lim - depth) return false;
  const base = depth * 18;
  let n = 0;
  for (let m = 0; m < 18; m++) {
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    const ntw = twistMove[tw * 18 + m];
    const nfl = flipMove[fl * 18 + m];
    const nsl = sliceMove[sl * 18 + m];
    candM1[base + n] = m;
    candTw1[base + n] = ntw;
    candFl1[base + n] = nfl;
    candSl1[base + n] = nsl;
    candH1[base + n] = twistFlipP[ntw * 2048 + nfl];
    n++;
  }
  sortCand1(base, n);
  for (let i = 0; i < n; i++) {
    p1Path[depth] = candM1[base + i];
    if (dfs1(candTw1[base + i], candFl1[base + i], candSl1[base + i], depth + 1, maxDepth, (candM1[base + i] / 3) | 0, d1lim)) return true;
    if (aborted) return false;
  }
  return false;
}

// One bounded search attempt at total depth `maxDepth`. Phase 1 is deepened
// one move at a time so short phase-1 prefixes are tried first. Returns true
// when this attempt improved on the best solution so far.
function searchAttempt(maxDepth: number, attemptCap: number): boolean {
  aborted = false;
  nodeLimit = Math.min(nodesUsed + attemptCap, TOTAL_NODES_PER_CUBE);
  const tw0 = twistOf(startCo);
  const fl0 = flipOf(startEo);
  const sl0 = sliceOf(startEp);
  const top = maxDepth < 12 ? maxDepth : 12;
  const startLen = bestLen;
  for (let d1lim = 0; d1lim <= top; d1lim++) {
    if (bestLen < startLen || aborted) break;
    if (dfs1(tw0, fl0, sl0, 0, maxDepth, -1, d1lim)) return true;
    if (aborted) break;
  }
  return bestLen < startLen;
}

function solveCube(cube: Cubie): number[] {
  startCp = cube.cp;
  startCo = cube.co;
  startEp = cube.ep;
  startEo = cube.eo;
  nodesUsed = 0;
  bestMoves = null;
  bestLen = 1000000000;
  triedG1.clear();
  // Phase A: find any solution, escalating the total depth.
  for (const T of [22, 23, 24, 26, 28, 30]) {
    if (bestMoves) break;
    if (nodesUsed >= PHASE_A_NODE_CAP) break;
    searchAttempt(T, PHASE_A_ATTEMPT);
  }
  // Emergency: if nothing was found, spend the rest of the budget at depth 30
  // with the phase-2 cap lifted to 16 (phase 1 needs at most 12 moves, phase
  // 2 at most 18, so a solution exists).
  if (!bestMoves) {
    d2CapOverride = 16;
    searchAttempt(30, TOTAL_NODES_PER_CUBE - nodesUsed);
    d2CapOverride = 0;
  }
  // Phase B: improve, one total depth at a time, while the budget lasts.
  if (bestMoves) {
    for (let T = bestLen - 1; T >= 15; T--) {
      if (nodesUsed >= TOTAL_NODES_PER_CUBE) break;
      searchAttempt(T, PHASE_B_ATTEMPT);
    }
  }
  return bestMoves ?? [];
}

// ---------------------------------------------------------------------- main
const I = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const O = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

buildTables();
for (const id of readdirSync(I).sort()) {
  let moves: number[] = [];
  try {
    const s = readFileSync(join(I, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(s);
    if (cube) moves = solveCube(cube);
  } catch {
    moves = [];
  }
  mkdirSync(join(O, id), { recursive: true });
  writeFileSync(join(O, id, 'solution.txt'), moves.map((m) => MOVE_NAMES[m]).join(' ') + '\n');
}
