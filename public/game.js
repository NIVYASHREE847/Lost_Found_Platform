/**
 * The town behind the hero, its small hidden-object game, and the pixel
 * pictures, sounds and confetti the rest of the page borrows.
 *
 * Nothing here is needed to search, post or claim. script.js calls it through
 * window.InocrealGame and carries on if this file did not load.
 *
 * Everything is drawn by code at a third of the screen's size and scaled up, so
 * there are no images to download. The town by day and by night is the light and
 * the dark theme.
 */
(() => {
  'use strict';

  const root = document.documentElement;
  const darkQuery = window.matchMedia('(prefers-color-scheme: dark)');
  const calmQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
  const isNight = () => {
    const chosen = root.getAttribute('data-theme');
    return chosen ? chosen === 'dark' : darkQuery.matches;
  };

  /* ----------------------------------------------------------- 1. sprites */

  const COLOURS = {
    k: '#1d1430',
    w: '#ffffff',
    r: '#e5484d',
    R: '#a3293a',
    y: '#ffc53d',
    Y: '#d98a00',
    b: '#4f7df3',
    B: '#2f4db3',
    g: '#4cb56a',
    G: '#2c7f4d',
    n: '#a9693a',
    N: '#6f4023',
    t: '#e9c18d',
    l: '#dfe3f2',
    d: '#8a90ad',
    c: '#8be0f2',
    p: '#ff9fb2'
  };

  const SPRITES = {
    umbrella: [
      '.....k......',
      '...kkbkk....',
      '..kbbwbbkk..',
      '.kbbbwbbbbk.',
      '.kbbbwbbbbk.',
      'kbbbbwbbbbbk',
      'kkBkkBkkBkkk',
      '.k..kn.k..k.',
      '.....n......',
      '.....n..n...',
      '.....n..n...',
      '......nn....'
    ],
    keys: [
      '..kkkk......',
      '.kyyyyk.....',
      'kyykkyykkkk.',
      'kyk..kyyyyyk',
      'kyk..kYYYYYk',
      'kyykkyykykyk',
      '.kYYYYkkykyk',
      '..kkkk..k.k.',
      '...kk.......',
      '..krrk......',
      '..krrk......',
      '...kk.......'
    ],
    wallet: [
      '............',
      '............',
      '.kkkkkkkkkk.',
      'kNNNNNNNNNNk',
      'knnnnnnnnnnk',
      'knnnnnnkkkkk',
      'knnnnnkttttk',
      'knnnnnktyytk',
      'knnnnnkttttk',
      'knnnnnnkkkkk',
      'kNNNNNNNNNNk',
      '.kkkkkkkkkk.'
    ],
    phone: [
      '..kkkkkkkk..',
      '.kddkkkkddk.',
      '.kcccccccck.',
      '.kcwwcccrck.',
      '.kcwcccccck.',
      '.kcccccccck.',
      '.kccwwwccck.',
      '.kcccccccck.',
      '.kccwwwwcck.',
      '.kcccccccck.',
      '.kdddkkdddk.',
      '..kkkkkkkk..'
    ],
    teddy: [
      '.kk......kk.',
      'knnk....knnk',
      'knnnkkkknnnk',
      '.knnnnnnnnk.',
      '.knknnnnknk.',
      '.knnttttnnk.',
      '..knttkttk..',
      '.kknnnnnnkk.',
      'knnkttttknnk',
      '.kkkttttkkk.',
      '.knnkkkknnk.',
      '..kk....kk..'
    ],
    board: [
      '................',
      '.kkkkkkkkkkkkkk.',
      'kNNNNNNNNNNNNNNk',
      'kNttttttttttttNk',
      'kNtwwwwttyyyytNk',
      'kNtwkkwttykkytNk',
      'kNtwwwwttyyyytNk',
      'kNtwkkwtttttttNk',
      'kNtwwwwttcccctNk',
      'kNtttttttckkctNk',
      'kNNNNNNNNNNNNNNk',
      '.kkkkkkkkkkkkkk.',
      '..kNk......kNk..',
      '..kNk......kNk..',
      '..kNk......kNk..',
      '..kkk......kkk..'
    ],
    letter: [
      '................',
      '................',
      '.kkkkkkkkkkkkkk.',
      'kllwwwwwwwwwwllk',
      'kwllwwwwwwwwllwk',
      'kwwllwwwwwwllwwk',
      'kwwwllwwwwllwwwk',
      'kwwwwllrrllwwwwk',
      'kwwwwwrrrrwwwwwk',
      'kwwwwwrrrrwwwwwk',
      'kwwwwwwrrwwwwwwk',
      'kwwwwwwwwwwwwwwk',
      'kllllllllllllllk',
      '.kkkkkkkkkkkkkk.',
      '................',
      '................'
    ],
    chest: [
      '................',
      '..kkkkkkkkkkkk..',
      '.knnnnnnnnnnnnk.',
      'knnNnnnnnnnnNnnk',
      'knnNnnnnnnnnNnnk',
      'kyyyyyyyyyyyyyyk',
      'kkkkkkkkkkkkkkkk',
      'kywykyywyykywyyk',
      'kkkkkkkyykkkkkkk',
      'knnNnnkyyknnNnnk',
      'knnNnnnkknnnNnnk',
      'knnNnnnnnnnnNnnk',
      'kyyyyyyyyyyyyyyk',
      'knnNnnnnnnnnNnnk',
      '.kkkkkkkkkkkkkk.',
      '................'
    ],
    coin: [
      '..kkkk..',
      '.kyyyyk.',
      'kyywyyYk',
      'kywyyyYk',
      'kywyyyYk',
      'kyyyyyYk',
      '.kYYYYk.',
      '..kkkk..'
    ]
  };

  const painted = new Map();

  /** The sprite as a small canvas. Cached: callers must not draw on it. */
  function picture(name) {
    if (painted.has(name)) return painted.get(name);
    const rows = SPRITES[name];
    const canvas = document.createElement('canvas');
    canvas.width = rows[0].length;
    canvas.height = rows.length;
    const context = canvas.getContext('2d');
    rows.forEach((row, y) =>
      [...row].forEach((code, x) => {
        if (!COLOURS[code]) return;
        context.fillStyle = COLOURS[code];
        context.fillRect(x, y, 1, 1);
      })
    );
    painted.set(name, canvas);
    return canvas;
  }

  /** A copy to put in the page. */
  function sprite(name) {
    const source = picture(name);
    const canvas = document.createElement('canvas');
    canvas.width = source.width;
    canvas.height = source.height;
    canvas.className = 'sprite';
    canvas.setAttribute('aria-hidden', 'true');
    canvas.getContext('2d').drawImage(source, 0, 0);
    return canvas;
  }

  document
    .querySelectorAll('[data-sprite]')
    .forEach((slot) => slot.replaceChildren(sprite(slot.dataset.sprite)));

  /* ------------------------------------------------------------ 2. sounds */

  // Off until the visitor turns them on, and made on the spot: no audio files.
  const TUNES = {
    tap: [[520, 0.05]],
    open: [
      [330, 0.05],
      [494, 0.07]
    ],
    coin: [
      [988, 0.07],
      [1319, 0.22]
    ],
    error: [
      [220, 0.1],
      [165, 0.16]
    ],
    win: [
      [523, 0.09],
      [659, 0.09],
      [784, 0.09],
      [1047, 0.28]
    ]
  };
  const SOUND_KEY = 'inocreal-sound';
  let audio = null;
  let soundOn = false;
  try {
    soundOn = localStorage.getItem(SOUND_KEY) === 'on';
  } catch {
    /* private mode: stays off */
  }

  function play(name) {
    if (!soundOn || !window.AudioContext) return;
    audio = audio || new window.AudioContext();
    if (audio.state === 'suspended') audio.resume();
    let at = audio.currentTime;
    for (const [pitch, length] of TUNES[name]) {
      const tone = audio.createOscillator();
      const volume = audio.createGain();
      tone.type = 'square';
      tone.frequency.value = pitch;
      volume.gain.setValueAtTime(0.05, at);
      volume.gain.exponentialRampToValueAtTime(0.0005, at + length);
      tone.connect(volume).connect(audio.destination);
      tone.start(at);
      tone.stop(at + length);
      at += length * 0.8;
    }
  }

  const soundToggle = document.getElementById('sound-toggle');
  if (soundToggle && window.AudioContext) {
    const show = () => soundToggle.setAttribute('aria-pressed', String(soundOn));
    soundToggle.hidden = false;
    show();
    soundToggle.addEventListener('click', () => {
      soundOn = !soundOn;
      show();
      play('coin');
      try {
        localStorage.setItem(SOUND_KEY, soundOn ? 'on' : 'off');
      } catch {
        /* private mode */
      }
    });
    document.addEventListener('click', (e) => {
      if (e.target.closest('.btn, .chip, .item-card__button, .tabbar button')) play('tap');
    });
  }

  /* ---------------------------------------------------------- 3. confetti */

  /** Coins and squares thrown up from an element. */
  function celebrate(from) {
    play('win');
    if (calmQuery.matches || !from) return;
    const box = from.getBoundingClientRect();
    const layer = document.createElement('div');
    layer.className = 'confetti';
    layer.setAttribute('aria-hidden', 'true');
    const colours = ['#ffc53d', '#e5484d', '#4cb56a', '#4f7df3', '#ff9fb2'];
    for (let i = 0; i < 36; i += 1) {
      const bit = i % 4 ? document.createElement('i') : sprite('coin');
      if (i % 4) bit.style.background = colours[i % colours.length];
      bit.style.left = box.left + box.width * Math.random() + 'px';
      bit.style.top = Math.min(box.top, window.innerHeight - 40) + 'px';
      const drift = (Math.random() - 0.5) * 320;
      const height = 120 + Math.random() * 220;
      bit.animate(
        [
          { transform: 'translate(0, 0)' },
          {
            transform: `translate(${drift * 0.6}px, ${-height}px)`,
            easing: 'cubic-bezier(0.5, 0, 1, 1)',
            offset: 0.4
          },
          { transform: `translate(${drift}px, ${window.innerHeight * 0.6}px)`, opacity: 0 }
        ],
        { duration: 1300 + Math.random() * 700, easing: 'cubic-bezier(0, 0, 0.4, 1)', fill: 'both' }
      );
      layer.appendChild(bit);
    }
    document.body.appendChild(layer);
    setTimeout(() => layer.remove(), 2100);
  }

  window.InocrealGame = { sprite, play, celebrate };

  /* ------------------------------------------------------- 4. the town map */

  const scene = document.getElementById('scene');
  if (!scene) return;

  const canvas = scene.querySelector('canvas');
  const view = canvas.getContext('2d');
  const spots = document.getElementById('scene-spots');
  const slots = document.getElementById('scene-slots');
  const score = document.getElementById('scene-score');
  const again = document.getElementById('scene-again');
  const panel = document.getElementById('hero-panel');

  const TREASURES = [
    ['umbrella', 'an umbrella'],
    ['keys', 'a set of keys'],
    ['wallet', 'a wallet'],
    ['phone', 'a phone'],
    ['teddy', 'a teddy bear']
  ];

  let scale = 3;
  let width = 0;
  let height = 0;
  let field = { x: 0, w: 0 }; // the part of the town no text covers
  let ground = null; // everything that never moves, painted once
  let front = null; // what walkers pass behind
  let shade = null; // the night, with holes where there is light
  let lamps = [];
  let windows = [];
  let hidden = []; // { name, label, x, y, found }
  let walkers = [];
  let road = 0;
  let pond = null;
  const torch = { x: 0, y: 0, toX: 0, toY: 0, held: false };

  const layer = () => {
    const sheet = document.createElement('canvas');
    sheet.width = width;
    sheet.height = height;
    return sheet;
  };

  /** The same town every time for the same size. */
  function dice(seed) {
    let state = seed;
    return () => {
      state = (state * 1664525 + 1013904223) % 4294967296;
      return state / 4294967296;
    };
  }

  function disc(context, cx, cy, r, colour, squash = 1) {
    context.fillStyle = colour;
    for (let y = -r; y <= r; y += 1) {
      const half = Math.round(Math.sqrt(r * r - y * y));
      context.fillRect(cx - half, Math.round(cy + y * squash), half * 2, 1);
    }
  }

  function tree(context, x, y, size) {
    const r = size;
    disc(context, x, y, Math.round(r * 0.8), 'rgba(20, 40, 30, 0.28)', 0.35);
    context.fillStyle = COLOURS.k;
    context.fillRect(x - 3, y - 8, 6, 9);
    context.fillStyle = COLOURS.n;
    context.fillRect(x - 2, y - 8, 4, 8);
    const top = y - 6 - r;
    disc(context, x, top, r + 1, COLOURS.k);
    disc(context, x, top, r, '#2f8f57');
    disc(context, x - 1, top - 2, r - 3, '#4cb56a');
    disc(context, x - 3, top - 4, Math.max(2, r - 7), '#7fd17f');
  }

  function bush(context, x, y) {
    disc(context, x, y - 4, 8, COLOURS.k, 0.75);
    disc(context, x, y - 4, 7, '#2f8f57', 0.75);
    disc(context, x - 2, y - 6, 4, '#4cb56a', 0.75);
    context.fillStyle = COLOURS.p;
    context.fillRect(x + 2, y - 5, 2, 2);
    context.fillRect(x - 4, y - 4, 2, 2);
  }

  function house(context, x, y, w, roof, roofDark, sign) {
    const wall = y - 22;
    context.fillStyle = 'rgba(20, 40, 30, 0.28)';
    context.fillRect(x - 1, y, w + 4, 3);
    context.fillStyle = COLOURS.k;
    context.fillRect(x, wall, w, 23);
    context.fillStyle = '#ffefd0';
    context.fillRect(x + 1, wall, w - 2, 22);
    context.fillStyle = '#e8cf9f';
    context.fillRect(x + 1, y - 4, w - 2, 4);
    // roof: rows that widen towards the eaves
    for (let row = 0; row < 18; row += 1) {
      const inset = Math.max(-3, 6 - row);
      context.fillStyle = COLOURS.k;
      context.fillRect(x + inset - 1, wall - 16 + row, w - inset * 2 + 2, 1);
      if (row === 0 || row === 17) continue;
      context.fillStyle = row % 5 === 4 ? roofDark : roof;
      context.fillRect(x + inset, wall - 16 + row, w - inset * 2, 1);
    }
    const middle = x + Math.floor(w / 2);
    context.fillStyle = COLOURS.k;
    context.fillRect(middle - 5, y - 15, 10, 15);
    context.fillStyle = COLOURS.n;
    context.fillRect(middle - 4, y - 14, 8, 14);
    context.fillStyle = COLOURS.y;
    context.fillRect(middle + 1, y - 8, 2, 2);
    for (const at of [x + 5, x + w - 13]) {
      context.fillStyle = COLOURS.k;
      context.fillRect(at, y - 16, 8, 9);
      context.fillStyle = COLOURS.c;
      context.fillRect(at + 1, y - 15, 6, 7);
      context.fillStyle = COLOURS.w;
      context.fillRect(at + 1, y - 15, 2, 3);
      windows.push([at + 1, y - 15, 6, 7]);
    }
    if (sign) {
      context.fillStyle = COLOURS.k;
      context.fillRect(middle - 11, wall - 8, 22, 12);
      context.fillStyle = COLOURS.y;
      context.fillRect(middle - 10, wall - 7, 20, 10);
      // a magnifying glass
      disc(context, middle - 1, wall - 3, 3, COLOURS.k);
      disc(context, middle - 1, wall - 3, 2, COLOURS.w);
      context.fillStyle = COLOURS.k;
      context.fillRect(middle + 1, wall - 1, 2, 2);
      context.fillRect(middle + 2, wall, 2, 2);
    }
  }

  function lamp(context, x, y) {
    context.fillStyle = COLOURS.k;
    context.fillRect(x - 1, y - 24, 3, 24);
    context.fillRect(x - 3, y - 1, 7, 2);
    context.fillRect(x - 4, y - 31, 9, 8);
    context.fillStyle = '#fff0b8';
    context.fillRect(x - 3, y - 30, 7, 6);
    lamps.push([x, y - 27]);
  }

  function bench(context, x, y) {
    context.fillStyle = COLOURS.k;
    context.fillRect(x, y - 11, 26, 5);
    context.fillRect(x, y - 5, 26, 4);
    context.fillRect(x + 2, y - 2, 3, 4);
    context.fillRect(x + 21, y - 2, 3, 4);
    context.fillStyle = COLOURS.n;
    context.fillRect(x + 1, y - 10, 24, 3);
    context.fillRect(x + 1, y - 4, 24, 2);
  }

  function paint() {
    const random = dice(20261);
    windows = [];
    lamps = [];
    ground = layer();
    front = layer();
    const back = ground.getContext('2d');
    const fore = front.getContext('2d');
    const { x: fx, w: fw } = field;
    const at = (share) => Math.round(fx + fw * share);
    const small = height < 170;
    // Nothing to find behind the bar that keeps the score.
    const floor = Math.floor(score.closest('.scene__hud').offsetTop / scale) - 3;

    back.fillStyle = '#8fd06b';
    back.fillRect(0, 0, width, height);
    for (let i = 0; i < (width * height) / 90; i += 1) {
      const x = Math.floor(random() * width);
      const y = Math.floor(random() * height);
      back.fillStyle = random() < 0.5 ? '#7cc05c' : '#a5de7e';
      back.fillRect(x, y, 2, 1);
      back.fillRect(x + (random() < 0.5 ? 0 : 1), y - 1, 1, 1);
    }

    // The road runs the whole width, with a path up to the office.
    road = Math.round(small ? floor * 0.62 : height * 0.56);
    const office = at(0.5);
    const doorstep = road - (small ? 20 : 34);
    const paving = (x, y, w, h) => {
      back.fillStyle = '#c9a064';
      back.fillRect(x - 1, y - 1, w + 2, h + 2);
      back.fillStyle = '#ecd29b';
      back.fillRect(x, y, w, h);
      for (let i = 0; i < (w * h) / 60; i += 1) {
        back.fillStyle = '#dcbd80';
        back.fillRect(x + Math.floor(random() * (w - 3)), y + Math.floor(random() * h), 3, 1);
      }
    };
    paving(0, road, width, 18);
    paving(office - 7, doorstep, 14, road - doorstep + 1);
    back.fillStyle = '#ecd29b';
    back.fillRect(office - 7, road - 2, 14, 4);

    // Pond, lower right.
    pond = { x: at(0.83), y: Math.min(floor - 8, road + 40), r: small ? 14 : 24 };
    disc(back, pond.x, pond.y, pond.r + 2, '#c9a064', 0.5);
    disc(back, pond.x, pond.y, pond.r, '#3f8fe0', 0.5);
    disc(back, pond.x, pond.y - 1, pond.r - 4, '#5fb0f2', 0.5);

    for (let i = 0; i < width / 14; i += 1) {
      const x = Math.floor(random() * width);
      const y = Math.floor(random() * height);
      if (Math.abs(y - road - 9) < 14 || Math.abs(x - office) < 12) continue;
      back.fillStyle = ['#ffffff', '#ffd84d', '#ff9fb2'][i % 3];
      back.fillRect(x, y, 2, 2);
      back.fillRect(x + 4, y + 2, 2, 2);
    }

    // The far row, back to front. Things further down the screen are nearer.
    for (let x = 6; x < width + 12; x += 21) {
      tree(back, x + Math.floor(random() * 7), 22 + Math.floor(random() * 8), 10);
    }
    const houseWidth = small ? 40 : 46;
    const row = [
      [0.165, '#4f7df3', '#2f4db3'],
      [0.835, '#4cb56a', '#2c7f4d']
    ];
    // Neighbours only where they do not run into the office.
    const room = fw * 0.335 > houseWidth / 2 + 36;
    for (const [share, roof, dark] of room ? row : []) {
      house(back, at(share) - houseWidth / 2, doorstep - 6, houseWidth, roof, dark);
    }
    house(back, office - 27, doorstep, 54, '#e5484d', '#a3293a', true);

    const add = (list, name, x, y) =>
      list.push({ name, x: Math.round(x), y: Math.round(y), found: false });
    const list = [];

    // Each thing lies half behind something, so the thing goes down first.
    const bushA = { x: at(0.33), y: road - 5 };
    add(list, 'umbrella', bushA.x + 3, bushA.y - 13);
    const treeA = { x: at(small ? 0.68 : 0.7), y: road - 6 };
    add(list, 'keys', treeA.x + 5, treeA.y - 9);
    const seat = { x: at(small ? 0.3 : 0.36), y: Math.min(floor, road + (small ? 34 : 46)) };
    add(list, 'wallet', seat.x + 8, seat.y - 6);
    const bushB = { x: at(0.62), y: Math.min(floor, road + (small ? 34 : 62)) };
    add(list, 'phone', bushB.x - 13, bushB.y - 12);
    const treeB = { x: at(0.08), y: Math.min(floor, road + (small ? 36 : 58)) };
    add(list, 'teddy', treeB.x + 3, treeB.y - 12);

    hidden = list.map((item, i) => ({
      ...item,
      label: TREASURES[i][1],
      found: hidden[i]?.found || false
    }));

    // What stands in front of the hidden things has to be painted after them,
    // so it goes to its own sheets.
    behindRoad = () => {
      bush(view, bushA.x, bushA.y);
      tree(view, treeA.x, treeA.y, 11);
    };
    beforeRoad = () => {
      bench(view, seat.x, seat.y);
      bush(view, bushB.x, bushB.y);
      tree(view, treeB.x, treeB.y, small ? 10 : 13);
    };

    const lights = small ? [0.27, 0.74] : [0.05, 0.28, 0.62, 0.95];
    lights.forEach((share) => lamp(back, at(share), road - 3));
    if (!small) {
      tree(back, at(0.95) + 6, road - 26, 10);
      tree(fore, at(0.97), Math.min(height + 4, road + 78), 14);
      bush(fore, at(0.45), height - 2);
      bush(fore, at(0.2), height - 1);
    }
    // Under the text panel on wide screens: only seen at its edges.
    for (let x = 4; x < fx - 14; x += 26) {
      tree(fore, x + Math.floor(random() * 8), height - 2 + Math.floor(random() * 5), 12);
    }

    shade = layer();
    placeButtons();
  }

  let behindRoad = () => {};
  let beforeRoad = () => {};

  /* ------------------------------------------------------------ 5. moving */

  function person(x, y, step, shirt, hair, facing) {
    const px = Math.round(x);
    const py = Math.round(y);
    const swing = step % 2;
    view.fillStyle = 'rgba(20, 40, 30, 0.28)';
    view.fillRect(px - 5, py - 1, 10, 3);
    view.fillStyle = COLOURS.k;
    view.fillRect(px - 5, py - 17, 10, 10);
    view.fillRect(px - 5, py - 8, 10, 6);
    view.fillRect(px - 4 + swing, py - 3, 3, 4);
    view.fillRect(px + 1 - swing, py - 3, 3, 4);
    view.fillStyle = '#ffd9b0';
    view.fillRect(px - 4, py - 13, 8, 5);
    view.fillStyle = hair;
    view.fillRect(px - 4, py - 16, 8, 3);
    view.fillRect(facing > 0 ? px - 4 : px + 2, py - 13, 2, 3);
    view.fillStyle = COLOURS.k;
    view.fillRect(px + (facing > 0 ? 1 : -2), py - 11, 1, 2);
    view.fillStyle = shirt;
    view.fillRect(px - 4, py - 7, 8, 4);
  }

  function makeWalkers() {
    const { x, w } = field;
    walkers = [
      { x: x + w * 0.2, speed: 0.55, shirt: '#e5484d', hair: '#6f4023', lantern: true, lane: 9 },
      { x: x + w * 0.75, speed: -0.4, shirt: '#4f7df3', hair: '#2a1f45', lane: 15 }
    ];
  }

  /** A pool of warm light with stepped edges, cut out of the night. */
  function light(context, x, y, r) {
    const rings = (steps, colour) =>
      steps.forEach(([share, strength]) =>
        disc(context, Math.round(x), Math.round(y), Math.round(r * share), colour(strength))
      );
    context.globalCompositeOperation = 'destination-out';
    rings(
      [
        [1, 0.28],
        [0.8, 0.35],
        [0.58, 0.55]
      ],
      (strength) => `rgba(0, 0, 0, ${strength})`
    );
    context.globalCompositeOperation = 'source-over';
    rings(
      [
        [0.8, 0.07],
        [0.58, 0.09]
      ],
      (strength) => `rgba(255, 176, 70, ${strength})`
    );
  }

  function draw(tick) {
    view.drawImage(ground, 0, 0);

    // Glints on the pond.
    view.fillStyle = '#d6f1ff';
    for (let i = 0; i < 3; i += 1) {
      const x = pond.x - pond.r / 2 + ((tick * 0.4 + i * 11) % pond.r);
      view.fillRect(Math.round(x), pond.y - 4 + i * 4, 4, 1);
    }

    const show = (item) => {
      if (!item.found) view.drawImage(picture(item.name), item.x, item.y);
    };
    show(hidden[0]);
    show(hidden[1]);
    behindRoad();
    walkers.forEach((w) =>
      person(w.x, road + w.lane, Math.floor(tick / 3), w.shirt, w.hair, w.speed)
    );
    hidden.slice(2).forEach(show);
    beforeRoad();
    view.drawImage(front, 0, 0);

    if (isNight()) {
      const dark = shade.getContext('2d');
      dark.globalCompositeOperation = 'source-over';
      dark.clearRect(0, 0, width, height);
      dark.fillStyle = 'rgba(17, 20, 74, 0.77)';
      dark.fillRect(0, 0, width, height);
      lamps.forEach(([x, y]) => light(dark, x, y + 8, 26));
      walkers.filter((w) => w.lantern).forEach((w) => light(dark, w.x, road + w.lane - 6, 22));
      if (torch.held) light(dark, torch.x, torch.y, 34);
      view.drawImage(shade, 0, 0);
      view.fillStyle = '#ffd977';
      windows.forEach(([x, y, w, h]) => view.fillRect(x, y, w, h));
      view.fillStyle = '#fff0b8';
      lamps.forEach(([x, y]) => view.fillRect(x - 3, y - 3, 7, 6));
    }
  }

  let tick = 0;
  let visible = true;
  let timer = null;

  function frame() {
    timer = null;
    if (!visible || document.hidden || !ground) return;
    if (!calmQuery.matches) {
      tick += 1;
      walkers.forEach((w) => {
        w.x += w.speed;
        if (w.x < -12) w.x = width + 10;
        if (w.x > width + 12) w.x = -10;
      });
      torch.x += (torch.toX - torch.x) * 0.45;
      torch.y += (torch.toY - torch.y) * 0.45;
    } else {
      torch.x = torch.toX;
      torch.y = torch.toY;
    }
    draw(tick);
    // Sixteen frames a second suit pixel art and leave the phone's battery alone.
    if (!calmQuery.matches) timer = setTimeout(() => requestAnimationFrame(frame), 60);
  }

  const redraw = () => {
    if (!timer) requestAnimationFrame(frame);
  };

  /* ---------------------------------------------------------- 6. the game */

  function placeButtons() {
    spots.replaceChildren(
      ...hidden
        .filter((item) => !item.found)
        .map((item) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'scene__spot';
          button.setAttribute('aria-label', 'Something is lying here. Pick it up');
          button.style.left = (item.x + 6) * scale + 'px';
          button.style.top = (item.y + 6) * scale + 'px';
          button.addEventListener('click', () => pickUp(item, button));
          button.addEventListener('focus', () => aim(item.x + 6, item.y + 6));
          return button;
        })
    );
  }

  function aim(x, y) {
    torch.toX = x;
    torch.toY = y;
    if (!torch.held) {
      torch.x = x;
      torch.y = y;
    }
    torch.held = true;
    redraw();
  }

  function showScore() {
    const found = hidden.filter((item) => item.found).length;
    slots.replaceChildren(
      ...TREASURES.map(([name], i) => {
        const slot = document.createElement('li');
        slot.className = 'slot' + (hidden[i].found ? ' is-found' : '');
        slot.appendChild(sprite(name));
        return slot;
      })
    );
    again.hidden = found < TREASURES.length;
    return found;
  }

  function pickUp(item, button) {
    item.found = true;
    const next = button.nextElementSibling || button.previousElementSibling;
    const hadFocus = document.activeElement === button;
    button.remove();

    if (!calmQuery.matches) {
      const flying = sprite(item.name);
      flying.classList.add('scene__flying');
      flying.style.left = button.style.left;
      flying.style.top = button.style.top;
      scene.appendChild(flying);
      flying.addEventListener('animationend', () => flying.remove(), { once: true });
    }

    const found = showScore();
    if (found === TREASURES.length) {
      score.textContent = 'All five found! Now for the real ones.';
      celebrate(slots);
      if (hadFocus) again.focus({ preventScroll: true });
    } else {
      play('coin');
      score.textContent = `You found ${item.label}. ${TREASURES.length - found} to go.`;
      if (hadFocus && next) next.focus({ preventScroll: true });
    }
    redraw();
  }

  again.addEventListener('click', () => {
    hidden.forEach((item) => (item.found = false));
    score.textContent = 'Five things are lost in this town. Can you spot them?';
    showScore();
    placeButtons();
    spots.firstElementChild.focus({ preventScroll: true });
    redraw();
  });

  /* --------------------------------------------------------- 7. start here */

  function layout() {
    const box = scene.getBoundingClientRect();
    if (!box.width || !box.height) return;
    const wide = getComputedStyle(scene).position === 'absolute';
    scale = wide ? 3 : 2;
    const w = Math.ceil(box.width / scale);
    const h = Math.ceil(box.height / scale);
    if (w === width && h === height && ground) return;
    width = canvas.width = w;
    height = canvas.height = h;
    canvas.style.width = w * scale + 'px';
    canvas.style.height = h * scale + 'px';
    const edge = wide ? (panel.getBoundingClientRect().right - box.left) / scale + 8 : 0;
    field = { x: Math.round(edge), w: Math.round(width - edge) };
    makeWalkers();
    paint();
    showScore();
    if (timer) clearTimeout(timer);
    timer = null;
    frame();
  }

  const hero = scene.closest('.hero');
  hero.addEventListener(
    'pointermove',
    (e) => {
      const box = scene.getBoundingClientRect();
      aim((e.clientX - box.left) / scale, (e.clientY - box.top) / scale);
    },
    { passive: true }
  );
  hero.addEventListener('pointerleave', (e) => {
    if (e.pointerType !== 'mouse') return;
    torch.held = false;
    redraw();
  });

  new MutationObserver(redraw).observe(root, {
    attributes: true,
    attributeFilter: ['data-theme']
  });
  darkQuery.addEventListener('change', redraw);
  calmQuery.addEventListener('change', redraw);
  document.addEventListener('visibilitychange', redraw);
  if ('IntersectionObserver' in window) {
    new IntersectionObserver((entries) => {
      visible = entries.at(-1).isIntersecting;
      redraw();
    }).observe(scene);
  }

  let resizing;
  new ResizeObserver(() => {
    clearTimeout(resizing);
    resizing = setTimeout(layout, ground ? 150 : 0);
  }).observe(scene);
})();
