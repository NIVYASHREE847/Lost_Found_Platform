/**
 * Builds public/fonts/inocreal-pixel.woff, the headline font, from the drawings
 * below. No dependency and no download: edit a drawing, then run
 *
 *   node scripts/build-pixel-font.js
 *
 * One drawn pixel is a tenth of the font size, so the font is sharpest at
 * 10, 20, 30, 40 and 50 px. Rows 1-7 stand on the baseline, rows 8-9 hang below.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const UNIT = 100;
const EM = 1000;
const ASCENT = 800;
const DESCENT = 200;
const ROWS_ABOVE = 7;

/* ---------------------------------------------------------------- drawings */

const _ = '......';
const S = '##..##';
const caps = (...rows) => rows;
const small = (...rows) => ['.', '.', ...rows];
const times = (n, row) => Array(n).fill(row);

const GLYPHS = {
  A: caps('.####.', S, S, '######', S, S, S),
  B: caps('#####.', S, S, '#####.', S, S, '#####.'),
  C: caps('.####.', S, '##....', '##....', '##....', S, '.####.'),
  D: caps('####..', '##.##.', S, S, S, '##.##.', '####..'),
  E: caps('######', '##....', '##....', '#####.', '##....', '##....', '######'),
  F: caps('######', '##....', '##....', '#####.', '##....', '##....', '##....'),
  G: caps('.####.', S, '##....', '##.###', S, S, '.#####'),
  H: caps(S, S, S, '######', S, S, S),
  I: caps('####', ...times(5, '.##.'), '####'),
  J: caps('...###', '....##', '....##', '....##', S, S, '.####.'),
  K: caps(S, '##.##.', '####..', '###...', '####..', '##.##.', S),
  L: caps(...times(6, '##....'), '######'),
  M: caps('##....##', '###..###', '########', '##.##.##', ...times(3, '##....##')),
  N: caps('##...##', '###..##', '####.##', '##.####', '##..###', '##...##', '##...##'),
  O: caps('.####.', ...times(5, S), '.####.'),
  P: caps('#####.', S, S, '#####.', '##....', '##....', '##....'),
  Q: caps('.####..', '##..##.', '##..##.', '##..##.', '##.###.', '##..##.', '.###.##'),
  R: caps('#####.', S, S, '#####.', '####..', '##.##.', S),
  S: caps('.#####', '##....', '##....', '.####.', '....##', '....##', '#####.'),
  T: caps('######', ...times(6, '..##..')),
  U: caps(...times(6, S), '.####.'),
  V: caps(...times(5, S), '.####.', '..##..'),
  W: caps(...times(3, '##....##'), '##.##.##', '########', '###..###', '##....##'),
  X: caps(S, S, '.####.', '..##..', '.####.', S, S),
  Y: caps(S, S, S, '.####.', '..##..', '..##..', '..##..'),
  Z: caps('######', '....##', '...##.', '..##..', '.##...', '##....', '######'),

  a: small('.####.', '....##', '.#####', S, '.#####'),
  b: caps('##....', '##....', '#####.', S, S, S, '#####.'),
  c: small('.####', '##...', '##...', '##...', '.####'),
  d: caps('....##', '....##', '.#####', S, S, S, '.#####'),
  e: small('.####.', S, '######', '##....', '.####.'),
  f: caps('..###', '.##..', '#####', ...times(4, '.##..')),
  g: small('.#####', S, S, S, '.#####', '....##', '.####.'),
  h: caps('##....', '##....', '#####.', S, S, S, S),
  i: caps('##', '..', ...times(5, '##')),
  j: caps('..##', '....', ...times(6, '..##'), '###.'),
  k: caps('##....', '##....', S, '##.##.', '####..', '##.##.', S),
  l: caps(...times(6, '##.'), '.##'),
  m: small('#######.', ...times(4, '##.##.##')),
  n: small('#####.', S, S, S, S),
  o: small('.####.', S, S, S, '.####.'),
  p: small('#####.', S, S, S, '#####.', '##....', '##....'),
  q: small('.#####', S, S, S, '.#####', '....##', '....##'),
  r: small('##.##', '###..', '##...', '##...', '##...'),
  s: small('.#####', '##....', '.####.', '....##', '#####.'),
  t: caps('.##..', '.##..', '#####', '.##..', '.##..', '.##..', '..###'),
  u: small(S, S, S, S, '.#####'),
  v: small(S, S, S, '.####.', '..##..'),
  w: small('##.##.##', '##.##.##', '##.##.##', '########', '.##..##.'),
  x: small(S, '.####.', '..##..', '.####.', S),
  y: small(S, S, S, S, '.#####', '....##', '.####.'),
  z: small('######', '...##.', '..##..', '.##...', '######'),

  0: caps('.####.', S, '##.###', '###.##', S, S, '.####.'),
  1: caps('..##..', '.###..', ...times(4, '..##..'), '.####.'),
  2: caps('.####.', S, '....##', '...##.', '..##..', '.##...', '######'),
  3: caps('.####.', S, '....##', '..###.', '....##', S, '.####.'),
  4: caps('...##.', '..###.', '.####.', '##.##.', '######', '...##.', '...##.'),
  5: caps('######', '##....', '#####.', '....##', '....##', S, '.####.'),
  6: caps('.####.', '##....', '##....', '#####.', S, S, '.####.'),
  7: caps('######', '....##', '...##.', '...##.', '..##..', '..##..', '..##..'),
  8: caps('.####.', S, S, '.####.', S, S, '.####.'),
  9: caps('.####.', S, S, '.#####', '....##', '....##', '.####.'),

  '.': caps(...times(5, '..'), '##', '##'),
  ',': caps(...times(5, '...'), '.##', '.##', '##.'),
  ':': caps('..', '..', '##', '##', '..', '##', '##'),
  ';': caps('...', '...', '.##', '.##', '...', '.##', '.##', '##.'),
  '!': caps(...times(5, '##'), '..', '##'),
  '?': caps('.####.', S, '....##', '...##.', '..##..', _, '..##..'),
  "'": caps('##', '##', '#.'),
  '\u2019': caps('.##', '.##', '##.'),
  '\u2018': caps('.##', '##.', '##.'),
  '"': caps('##.##', '##.##'),
  '\u201c': caps('.##.##', '##.##.', '##.##.'),
  '\u201d': caps('.##.##', '.##.##', '##.##.'),
  '-': caps(...times(3, '....'), '####'),
  '\u2013': caps(...times(3, '.....'), '#####'),
  '\u2014': caps(...times(3, '........'), '########'),
  '+': caps(_, '..##..', '..##..', '######', '..##..', '..##..'),
  '=': caps(_, _, '######', _, '######'),
  '/': caps('....##', '....##', '...##.', '..##..', '.##...', '##....', '##....'),
  '(': caps('.##', '##.', ...times(3, '##.'), '##.', '.##'),
  ')': caps('##.', '.##', ...times(3, '.##'), '.##', '##.'),
  '&': caps('.###...', '##.##..', '.###...', '.###.##', '##.###.', '##..##.', '.###.##'),
  '%': caps('##...##', '##..##.', '...##..', '..##...', '.##....', '##..##.', '#...##.'),
  '#': caps('.##.##.', '#######', '.##.##.', '.##.##.', '.##.##.', '#######', '.##.##.'),
  '*': caps(_, S, '.####.', '######', '.####.', S),
  '\u00b7': caps('..', '..', '..', '##', '##'),
  '\u00d7': caps(_, _, S, '.####.', '..##..', '.####.', S),
  '\u2026': caps(...times(5, '........'), '##.##.##', '##.##.##')
};

/* ---------------------------------------------------------------- outlines */

/** The outline of the drawn pixels, so that neighbours share no visible seam. */
function contours(rows) {
  const on = (x, y) => rows[y]?.[x] === '#';
  const from = new Map();
  const edge = (x1, y1, x2, y2) => {
    const key = x1 + ',' + y1;
    if (!from.has(key)) from.set(key, []);
    from.get(key).push([x2, y2]);
  };
  rows.forEach((row, y) => {
    for (let x = 0; x < row.length; x += 1) {
      if (!on(x, y)) continue;
      if (!on(x - 1, y)) edge(x, y + 1, x, y);
      if (!on(x, y - 1)) edge(x, y, x + 1, y);
      if (!on(x + 1, y)) edge(x + 1, y, x + 1, y + 1);
      if (!on(x, y + 1)) edge(x + 1, y + 1, x, y + 1);
    }
  });

  const loops = [];
  for (const [start, targets] of from) {
    while (targets.length) {
      const loop = [];
      let at = start;
      do {
        const [x, y] = at.split(',').map(Number);
        loop.push([x, y]);
        at = from.get(at).pop().join(',');
      } while (at !== start);
      // Points in the middle of a straight side say nothing.
      const corner = loop.filter(([x, y], i) => {
        const [px, py] = loop.at(i - 1);
        const [nx, ny] = loop[(i + 1) % loop.length];
        return !((px === x && nx === x) || (py === y && ny === y));
      });
      loops.push(corner.map(([x, y]) => [x * UNIT, (ROWS_ABOVE - y) * UNIT]));
    }
  }
  return loops;
}

/* ------------------------------------------------------------------ tables */

const bytes = (size, write) => {
  const buffer = Buffer.alloc(size);
  let at = 0;
  const put = {
    u8: (v) => (at = buffer.writeUInt8(v, at)),
    u16: (...vs) => vs.forEach((v) => (at = buffer.writeUInt16BE(v & 0xffff, at))),
    i16: (...vs) => vs.forEach((v) => (at = buffer.writeInt16BE(v, at))),
    u32: (...vs) => vs.forEach((v) => (at = buffer.writeUInt32BE(v >>> 0, at))),
    text: (v) => (at += buffer.write(v, at, 'latin1'))
  };
  write(put);
  return buffer;
};
const pad4 = (buffer) => Buffer.concat([buffer, Buffer.alloc((4 - (buffer.length % 4)) % 4)]);

function glyph(rows) {
  const loops = contours(rows);
  if (!loops.length) return { data: Buffer.alloc(0), points: 0, loops: 0, box: [0, 0, 0, 0] };
  const all = loops.flat();
  const xs = all.map((p) => p[0]);
  const ys = all.map((p) => p[1]);
  const box = [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
  const data = bytes(10 + loops.length * 2 + 2 + all.length * 5, (put) => {
    put.i16(loops.length, ...box);
    let last = -1;
    loops.forEach((loop) => put.u16((last += loop.length)));
    put.u16(0); // no hinting instructions
    all.forEach(() => put.u8(1)); // every point is on the curve
    for (const axis of [0, 1]) {
      all.forEach((p, i) => put.i16(p[axis] - (i ? all[i - 1][axis] : 0)));
    }
  });
  return { data: pad4(data), points: all.length, loops: loops.length, box };
}

function build() {
  const chars = Object.keys(GLYPHS)
    .map((char) => ({ code: char.codePointAt(0), rows: GLYPHS[char] }))
    .sort((a, b) => a.code - b.code);
  const width = (rows) => Math.max(...rows.map((row) => row.length));
  const missing = ['######', ...times(5, S), '######'];
  const list = [
    { rows: missing, advance: 7 },
    { code: 32, rows: [], advance: 4 },
    ...chars.map(({ code, rows }) => ({ code, rows, advance: width(rows) + 1 }))
  ].map((entry) => ({ ...entry, ...glyph(entry.rows), advance: entry.advance * UNIT }));

  const coded = list.map((g, index) => ({ code: g.code, index })).filter((g) => g.code);
  const segments = coded.length + 1;
  const power = 2 ** Math.floor(Math.log2(segments));
  const cmapSize = 16 + segments * 8;
  const box = [0, 1, 2, 3].map((i) =>
    Math[i < 2 ? 'min' : 'max'](...list.filter((g) => g.points).map((g) => g.box[i]))
  );
  const names = [
    [1, 'Inocreal Pixel'],
    [2, 'Regular'],
    [3, 'Inocreal Pixel 1'],
    [4, 'Inocreal Pixel'],
    [5, 'Version 1.0'],
    [6, 'InocrealPixel']
  ].map(([id, text]) => ({ id, data: Buffer.from(text, 'utf16le').swap16() }));

  let offset = 0;
  const offsets = [0, ...list.map((g) => (offset += g.data.length))];

  const tables = {
    'OS/2': bytes(96, (put) => {
      put.u16(4);
      put.i16(600);
      put.u16(700, 5, 0);
      put.i16(650, 600, 0, 75, 650, 600, 0, 350, 50, 300, 0);
      put.u32(0, 0, 0, 0, 0); // panose (10 bytes) and unicode ranges (16) follow
      put.u32(0);
      put.u16(0);
      put.text('INOC');
      put.u16(0x40, coded[0].code, coded.at(-1).code);
      put.i16(ASCENT, -DESCENT, 0);
      put.u16(ASCENT, DESCENT);
      put.u32(1, 0);
      put.i16(500, 700);
      put.u16(0, 32, 1);
    }),
    cmap: bytes(12 + cmapSize, (put) => {
      put.u16(0, 1, 3, 1);
      put.u32(12);
      put.u16(4, cmapSize, 0, segments * 2, power * 2, Math.log2(power), (segments - power) * 2);
      coded.forEach((g) => put.u16(g.code));
      put.u16(0xffff, 0);
      coded.forEach((g) => put.u16(g.code));
      put.u16(0xffff);
      coded.forEach((g) => put.u16(g.index - g.code));
      put.u16(1);
      times(segments, 0).forEach((v) => put.u16(v));
    }),
    glyf: Buffer.concat(list.map((g) => g.data)),
    head: bytes(54, (put) => {
      put.u32(0x00010000, 0x00010000, 0, 0x5f0f3cf5);
      put.u16(3, EM);
      put.u32(0, 0, 0, 0); // created and modified: fixed, so that a rebuild changes nothing
      put.i16(...box);
      put.u16(0, 10);
      put.i16(2, 1, 0);
    }),
    hhea: bytes(36, (put) => {
      put.u32(0x00010000);
      put.i16(ASCENT, -DESCENT, 0);
      put.u16(Math.max(...list.map((g) => g.advance)));
      put.i16(0, 0, box[2], 1, 0, 0, 0, 0, 0, 0, 0);
      put.u16(list.length);
    }),
    hmtx: bytes(list.length * 4, (put) =>
      list.forEach((g) => {
        put.u16(g.advance);
        put.i16(g.box[0]);
      })
    ),
    loca: bytes(offsets.length * 4, (put) => put.u32(...offsets)),
    maxp: bytes(32, (put) => {
      put.u32(0x00010000);
      put.u16(list.length, Math.max(...list.map((g) => g.points)));
      put.u16(Math.max(...list.map((g) => g.loops)), 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0);
    }),
    name: bytes(6 + names.length * 12 + names.reduce((n, r) => n + r.data.length, 0), (put) => {
      put.u16(0, names.length, 6 + names.length * 12);
      let at = 0;
      names.forEach((r) => {
        put.u16(3, 1, 0x409, r.id, r.data.length, at);
        at += r.data.length;
      });
      names.forEach((r) => r.data.forEach((byte) => put.u8(byte)));
    }),
    post: bytes(32, (put) => put.u32(0x00030000, 0, 0, 0, 0, 0, 0, 0))
  };

  return woff(tables);
}

const checksum = (buffer) => {
  let sum = 0;
  const padded = pad4(buffer);
  for (let i = 0; i < padded.length; i += 4) sum = (sum + padded.readUInt32BE(i)) >>> 0;
  return sum;
};

function woff(tables) {
  const tags = Object.keys(tables).sort();
  const power = 2 ** Math.floor(Math.log2(tags.length));
  const directory = (put, at) =>
    tags.forEach((tag) => {
      put.text(tag);
      put.u32(checksum(tables[tag]), at, tables[tag].length);
      at += pad4(tables[tag]).length;
    });
  const sfntHeader = bytes(12 + tags.length * 16, (put) => {
    put.u32(0x00010000);
    put.u16(tags.length, power * 16, Math.log2(power), (tags.length - power) * 16);
    directory(put, 12 + tags.length * 16);
  });
  const total = checksum(sfntHeader) + tags.reduce((sum, tag) => sum + checksum(tables[tag]), 0);
  const checksums = Object.fromEntries(tags.map((tag) => [tag, checksum(tables[tag])]));
  tables.head.writeUInt32BE((0xb1b0afba - (total >>> 0)) >>> 0, 8);

  const packed = tags.map((tag) => {
    const deflated = zlib.deflateSync(tables[tag], { level: 9 });
    return deflated.length < tables[tag].length ? deflated : tables[tag];
  });
  const headerSize = 44 + tags.length * 20;
  const size = headerSize + packed.reduce((n, data) => n + pad4(data).length, 0);
  const sfntSize = sfntHeader.length + tags.reduce((n, tag) => n + pad4(tables[tag]).length, 0);
  const header = bytes(headerSize, (put) => {
    put.text('wOFF');
    put.u32(0x00010000, size);
    put.u16(tags.length, 0);
    put.u32(sfntSize);
    put.u16(1, 0);
    put.u32(0, 0, 0, 0, 0);
    let at = headerSize;
    tags.forEach((tag, i) => {
      put.text(tag);
      put.u32(at, packed[i].length, tables[tag].length, checksums[tag]);
      at += pad4(packed[i]).length;
    });
  });
  return Buffer.concat([header, ...packed.map(pad4)]);
}

const target = path.join(__dirname, '..', 'public', 'fonts', 'inocreal-pixel.woff');
const font = build();
fs.writeFileSync(target, font);
console.log(`${path.relative(process.cwd(), target)}: ${font.length} bytes`);
