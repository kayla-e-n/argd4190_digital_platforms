// code forked from https://oscarbeamish.com/lab/falling-2d-objects/ 

/*
 * Falling 2D objects, on Matter.js
 *
 * Smiley faces drop into a box, bounce, roll and pile up. Click or
 * tap to drop one where you pressed. Press on one and drag to throw it.
 * Matter.js does the physics. The drawing is done here, on a plain 2D canvas,
 * so the shapes can look like anything you like.
 *
 *   <div id="box" style="position: relative; height: 420px"></div>
 *
 *   <script type="module">
 *     import { createFallingObjects } from './falling-objects.js';
 *
 *     const box = await createFallingObjects(document.querySelector('#box'));
 *     box.start();
 *   </script>
 *
 * Matter.js loads from cdnjs the first time, unless the page already has it.
 */

const MATTER_URL = 'https://cdnjs.cloudflare.com/ajax/libs/matter-js/0.20.0/matter.min.js';
const MATTER_SRI = 'sha512-6+7rTBmR6pRFe9fa0vCFjFaHZj/XYa7774bEBzRtxgdpIJOS++R3cKd6Prg/eJmxtsJotd8KAg4g57uuVQsZKA==';

let loading = null;

/** Load Matter.js once, however many boxes are on the page */
export function loadMatter() {
  if (window['Matter']) return Promise.resolve(window['Matter']);
  if (!loading) {
    loading = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = MATTER_URL;
      script.integrity = MATTER_SRI;
      script.crossOrigin = 'anonymous';
      script.onload = () => resolve(window['Matter']);
      script.onerror = () => {
        loading = null;
        script.remove();
        reject(new Error('Matter.js did not load'));
      };
      document.head.append(script);
    });
  }
  return loading;
}

const DEFAULTS = {
  gravity: 0.6, // 1 is Matter's default; lower falls slower and floatier
  faces: 1, // share of drops that are smiley faces, the rest are blocks
  size: [0.035, 0.11], // radius range, as a share of the box's size
  start: 10, // dropped one at a time the first time the box is on screen
  max: 70, // past this, the oldest shrinks away
  colors: { face: '#8C6057', ink: '#8C6057', paper: '#8C6057' },
};

const STEP = 1000 / 60; // the physics steps at 60 a second, whatever the screen does
const GROW = 320; // ms for a new object to grow to full size
const SHRINK = 240; // ms for an old one to shrink away
const SMALL = 0.12; // the size a new object starts at
const WALL = 400; // walls this thick can't be thrown through
const TAU = Math.PI * 2;

// Quick out, a small overshoot, then back to 1
const easeOutBack = (t) => 1 + 2.2 * (t - 1) ** 3 + 1.2 * (t - 1) ** 2;

export async function createFallingObjects(host, options = {}) {
  const Matter = await loadMatter();
  const { Engine, Bodies, Body, Composite, Constraint, Query, Sleeping } = Matter;

  const opts = { ...DEFAULTS, ...options, colours: { ...DEFAULTS.colours, ...options.colours } };
  const colour = opts.colours;
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;

  const canvas = document.createElement('canvas');
canvas.style.cssText =
  'position: absolute; inset: 0; width: 100%; height: 100%; touch-action: manipulation; cursor: crosshair; z-index: 1;';
  host.append(canvas);
  const ctx = canvas.getContext('2d');

  const staticImage = document.createElement('img');
    staticImage.src = './images/personas.png';
    staticImage.style.cssText = `
        position: absolute;
        width: 800px;
        height: auto;
        left: 50%;
        top: 75%;
        transform: translate(-50%, -50%);
        z-index: 10;
        pointer-events: none;
    `;

host.append(staticImage);
const faceImages = [];

const imagePaths = [
  './images/cat.png',
  './images/computer-mouse.png',
  './images/hourglass.png',
  './images/k.png',
  './images/loading.png',
  './images/organic.png'
];

for (const src of imagePaths) {
  const img = new Image();

  img.onload = () => {
    console.log('Loaded:', src);
    kick();
  };

  img.onerror = () => {
    console.error('Could not load:', src);
  };

  img.src = src;
  faceImages.push(img);
}

  // Sleeping lets bodies at rest drop out of the sums, and tells us when to stop drawing
  const engine = Engine.create({ enableSleeping: true });
  engine.gravity.y = opts.gravity;

  let width = 0;
  let height = 0;
  let dpr = 1;
  let walls = [];
  const items = []; // { body, kind, age, scale, leaving, out, from }
  let grab = null; // { item, constraint, id }
  let press = null; // a press on empty space, which becomes a drop if it doesn't move
  let queued = 0;
  let queueClock = 0;
  let started = false;
  let dropped = false;
  let onScreen = false;
  let raf = 0;
  let last = 0;
  let spare = 0;

  // ---- Size ---------------------------------------------------------------

  function resize() {
    const box = host.getBoundingClientRect();
    if (!box.width || !box.height) return;
    width = box.width;
    height = box.height;
    dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);

    // A floor and two walls, rebuilt to fit. The walls run well above the
    // top, so a throw upwards comes back down instead of out of the box.
    Composite.remove(engine.world, walls);
    walls = [
      Bodies.rectangle(width / 2, height + WALL / 2, width + WALL * 2, WALL, { isStatic: true }),
      Bodies.rectangle(-WALL / 2, WALL / 2 - height, WALL, height * 4 + WALL, { isStatic: true }),
      Bodies.rectangle(width + WALL / 2, WALL / 2 - height, WALL, height * 4 + WALL, { isStatic: true }),
    ];
    Composite.add(engine.world, walls);

    // Anything the new size left outside the box comes back in
    for (const { body } of items) {
      const r = (body.bounds.max.x - body.bounds.min.x) / 2;
      const x = Math.min(Math.max(body.position.x, r), Math.max(r, width - r));
      const y = Math.min(body.position.y, height - r);
      if (x !== body.position.x || y !== body.position.y) Body.setPosition(body, { x, y });
    }
    wakeAll();
    draw();
    kick();
  }

  // ---- Objects ------------------------------------------------------------

  function wakeAll() {
    for (const item of items) Sleeping.set(item.body, false);
  }

  function setScale(item, scale) {
    const by = scale / item.scale;
    Body.scale(item.body, by, by);
    item.scale = scale;
  }

  function add(x, y) {
    if (!width) return;
    const base = Math.sqrt(width * height);
    const [lo, hi] = opts.size;
    // Mostly small and middling, now and then a big one
    const r = Math.max(10, base * (lo + (hi - lo) * Math.random() ** 1.5));
    x = Math.min(Math.max(x ?? r + Math.random() * (width - r * 2), r), Math.max(r, width - r));
    y = y ?? r * 1.2;

    const kind = Math.random() < opts.faces ? 'face' : Math.random() < 0.5 ? 'box' : 'block';
    const body =
      kind === 'face'
        ? Bodies.circle(x, y, r, { restitution: 0.6, friction: 0.04, frictionAir: 0.005 })
        : Bodies.rectangle(x, y, r * (1.8 + Math.random()), r * (1.1 + Math.random() * 0.6), {
            restitution: 0.2,
            friction: 0.6,
            angle: (Math.random() - 0.5) * 0.8,
          });

    // It starts small and grows, so it pushes its neighbours aside
    // instead of appearing inside them
    // const item = { body, kind, age: 0, scale: 1, leaving: false, out: 0, from: 1 };
    const item = {
        body,
        kind,
        image: kind === 'face'
            ? faceImages[Math.floor(Math.random() * faceImages.length)]
            : null,
        age: 0,
        scale: 1,
        leaving: false,
        out: 0,
        from: 1
};
    setScale(item, SMALL);
    Composite.add(engine.world, body);
    items.push(item);

    const live = items.filter((it) => !it.leaving);
    if (live.length > opts.max) leave(live[0]);
    wakeAll();
  }

  function leave(item) {
    if (grab?.item === item) release();
    item.leaving = true;
    item.from = item.scale;
    item.out = 0;
    wakeAll(); // anything resting on it should fall as it goes
  }

  function remove(index) {
    const item = items[index];
    if (grab?.item === item) release();
    Composite.remove(engine.world, item.body);
    items.splice(index, 1);
    wakeAll();
  }

  // ---- Time ---------------------------------------------------------------

  function step() {
    if (queued && (queueClock -= STEP) <= 0) {
      queued--;
      queueClock = 300;
      add();
    }

    for (let i = items.length - 1; i >= 0; i--) {
      const item = items[i];
      if (item.leaving) {
        item.out += STEP;
        const t = Math.min(item.out / SHRINK, 1);
        if (t === 1) {
          remove(i);
          continue;
        }
        setScale(item, Math.max(0.02, item.from * (1 - t * t)));
      } else if (item.age < GROW) {
        item.age += STEP;
        setScale(item, SMALL + (1 - SMALL) * easeOutBack(Math.min(item.age / GROW, 1)));
      }
      if (item.body.position.y > height + WALL * 2) remove(i);
    }

    Engine.update(engine, STEP);
  }

  function settled() {
    return !grab && !queued && items.every((it) => it.body.isSleeping && !it.leaving && it.age >= GROW);
  }

  // A fixed step, however fast or slow the frames come, so it falls the same
  // on a 60Hz laptop and a 120Hz phone
  function frame(now) {
    raf = 0;
    spare += Math.min(now - last, 100);
    last = now;
    while (spare >= STEP) {
      step();
      spare -= STEP;
    }
    draw();
    // Once everything is asleep, stop drawing until something happens
    if (!settled()) raf = requestAnimationFrame(frame);
  }

  function kick() {
    if (!started || !onScreen || document.hidden) return;
    if (!dropped) {
      dropped = true;
      queued = opts.start;
    }
    if (reduced) {
      // No falling to watch: run the physics to rest, then draw it once
      for (let i = 0; i < 1200 && !settled(); i++) step();
      draw();
    } else if (!raf) {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
  }

  function halt() {
    cancelAnimationFrame(raf);
    raf = 0;
  }

  // ---- Drawing ------------------------------------------------------------

function drawFace(body, img) {
  const r = body.circleRadius;

  ctx.save();
  ctx.translate(body.position.x, body.position.y);
  ctx.rotate(body.angle);

  if (img && img.complete && img.naturalWidth > 0) {
    ctx.drawImage(img, -r, -r, r * 2, r * 2);
  } else {
    ctx.fillStyle = 'yellow';
    ctx.beginPath();
    ctx.arc(0, 0, r, 0, TAU);
    ctx.fill();
  }

  ctx.restore();
}


  function drawBlock(body, kind) {
    const v = body.vertices;
    ctx.beginPath();
    ctx.moveTo(v[0].x, v[0].y);
    for (let i = 1; i < v.length; i++) ctx.lineTo(v[i].x, v[i].y);
    ctx.closePath();
    ctx.fillStyle = kind === 'block' ? colour.ink : colour.paper;
    ctx.fill();
    ctx.stroke();
  }

  function draw() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.lineWidth = 1;
    ctx.strokeStyle = colour.ink;

    for (const item of items) {
      if (item.kind === 'face') drawFace(item.body, item.image);
      else drawBlock(item.body, item.kind);
    }

    // While you hold one: a hairline from your pointer to where you picked it up
    if (grab) {
      const a = grab.constraint.pointA;
      const b = Constraint.pointBWorld(grab.constraint);
      ctx.beginPath();
      ctx.moveTo(b.x, b.y);
      ctx.lineTo(a.x, a.y);
      ctx.stroke();
      ctx.fillStyle = colour.ink;
      ctx.fillRect(a.x - 3, a.y - 3, 6, 6);
    }
  }

  // ---- Pointer ------------------------------------------------------------

  function pointAt(x, y) {
    const box = canvas.getBoundingClientRect();
    return { x: x - box.left, y: y - box.top };
  }

  function itemAt(p) {
    const live = items.filter((it) => !it.leaving);
    const hits = Query.point(
      live.map((it) => it.body),
      p
    );
    // The last hit is the one drawn on top
    return hits.length ? live.find((it) => it.body === hits[hits.length - 1]) : null;
  }

  function release() {
    if (!grab) return;
    Composite.remove(engine.world, grab.constraint);
    grab = null;
  }

  function onDown(e) {
    if (e.button > 0 || grab) return;
    const p = pointAt(e.clientX, e.clientY);
    const item = reduced ? null : itemAt(p);

    if (!item) {
      press = { id: e.pointerId, x: p.x, y: p.y };
      return;
    }

    // Pick it up by the point you pressed, on a spring, so it swings from your hand
    const body = item.body;
    const constraint = Constraint.create({
      pointA: p,
      bodyB: body,
      pointB: { x: p.x - body.position.x, y: p.y - body.position.y },
      length: 0,
      stiffness: 0.2,
      damping: 0.05,
    });
    Composite.add(engine.world, constraint);
    grab = { item, constraint, id: e.pointerId };
    canvas.setPointerCapture(e.pointerId);
    canvas.style.cursor = 'grabbing';
    Sleeping.set(body, false);
    kick();
  }

  function onMove(e) {
    const p = pointAt(e.clientX, e.clientY);
    if (grab && e.pointerId === grab.id) {
      grab.constraint.pointA.x = p.x;
      grab.constraint.pointA.y = p.y;
      Sleeping.set(grab.item.body, false);
      kick();
    } else if (!grab && !reduced && e.pointerType === 'mouse') {
      canvas.style.cursor = itemAt(p) ? 'grab' : 'crosshair';
    }
  }

  function onUp(e) {
    if (grab && e.pointerId === grab.id) {
      release(); // it keeps whatever speed your hand gave it
      canvas.style.cursor = 'grab';
    } else if (press && e.pointerId === press.id) {
      const p = pointAt(e.clientX, e.clientY);
      if (Math.hypot(p.x - press.x, p.y - press.y) < 10) drop(p.x, p.y);
      press = null;
    }
  }

  function onCancel(e) {
    if (grab && e.pointerId === grab.id) release();
    if (press && e.pointerId === press.id) press = null;
  }

  // A finger on an object holds the object. A finger anywhere else still
  // scrolls the page, so the box never traps your thumb.
  function onTouchStart(e) {
    if (reduced || e.touches.length > 1) return;
    const t = e.touches[0];
    if (itemAt(pointAt(t.clientX, t.clientY))) e.preventDefault();
  }

  canvas.addEventListener('pointerdown', onDown);
  canvas.addEventListener('pointermove', onMove);
  canvas.addEventListener('pointerup', onUp);
  canvas.addEventListener('pointercancel', onCancel);
  canvas.addEventListener('touchstart', onTouchStart, { passive: false });

  // ---- Watching -----------------------------------------------------------

  const sizer = new ResizeObserver(resize);
  sizer.observe(host);

  // Nothing runs while the box is off screen or the tab is hidden
  const watcher = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting;
    if (onScreen) kick();
    else halt();
  });
  watcher.observe(host);

  function onVisibility() {
    if (document.hidden) halt();
    else kick();
  }
  document.addEventListener('visibilitychange', onVisibility);

  resize();

  // ---- Controls -----------------------------------------------------------

  function drop(x, y) {
    add(x, y);
    kick();
  }

  return {
    start() {
      started = true;
      kick();
    },
    stop() {
      started = false;
      halt();
    },
    /** Drop one at x, y in the box, or along the top at random */
    drop,
    /** Everything shrinks away */
    clear() {
      queued = 0;
      for (const item of items) if (!item.leaving) leave(item);
      kick();
    },
    destroy() {
      halt();
      sizer.disconnect();
      watcher.disconnect();
      document.removeEventListener('visibilitychange', onVisibility);
      Composite.clear(engine.world, false);
      Engine.clear(engine);
      canvas.remove();
      staticImage.remove();
    },
  };
}
