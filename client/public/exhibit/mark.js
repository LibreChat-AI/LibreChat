/**
 * Tells LibreChat what the page has at a place, and how far it is scrolled. `shim.js` loads it only
 * when a person begins to draw on the artifact. Like that script it shares the page with code we do
 * not control, so LibreChat takes what comes from here for something the page says about itself.
 */
(() => {
  const MAX_TEXT = 80;
  const MAX_INSIDE = 6;
  const MAX_PLACES = 50;
  /** Among more elements than this, it is not counted how many look the same. */
  const MAX_ALIKE = 1_000;
  const QUIET_MS = 150;
  /** Smaller than this part of the page, a mark stands for a point. */
  const SPOT = 0.0004;
  const GRID = [0.1, 0.5, 0.9];
  const FIELD = 'input,textarea,select,[contenteditable]';
  /** What people name when they talk about a page. */
  const NAMED =
    'h1,h2,h3,h4,h5,h6,button,a[href],img,svg,canvas,table,form,input,select,textarea,' +
    'librechat-artifact,[id],[role]';
  const PLACES = 'h1,h2,h3,h4,button,img,canvas,table,form,section[id],librechat-artifact';
  const root = document.scrollingElement;
  /** The places that were told last, so that LibreChat can choose one by its number. */
  let listed = [];
  let tell = () => {};
  let quiet;

  const clean = (text) => text.replace(/\s+/g, ' ').trim().slice(0, MAX_TEXT);
  /** Never what somebody typed into a field. */
  const textOf = (node) => {
    const given = node.getAttribute('aria-label') ?? node.getAttribute('alt');
    if (given !== null) {
      return given;
    }
    if (node.matches(FIELD)) {
      return node.getAttribute('placeholder') ?? '';
    }
    return node.querySelector('textarea,[contenteditable]') ? '' : (node.innerText ?? '');
  };
  /** Three buttons can all say "Order". Compares what is in the page's source, not what was typed. */
  const orderOf = (node) => {
    const all = document.getElementsByTagName(node.localName);
    if (all.length > MAX_ALIKE) {
      return '';
    }
    const same = [...all].filter(({ textContent }) => textContent === node.textContent);
    return same.length > 1 ? ` (${same.indexOf(node) + 1} of ${same.length})` : '';
  };
  const describe = (node) => {
    const id = node.id || node.getAttribute('name');
    const classes = [...node.classList].slice(0, 2).map((name) => `.${name}`);
    const name = [node.localName, id ? `#${id}` : '', ...classes].join('');
    const order = orderOf(node);
    return { name: name.slice(0, MAX_TEXT - order.length) + order, text: clean(textOf(node)) };
  };
  const boxOf = (node) => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return [x / innerWidth, y / innerHeight, width / innerWidth, height / innerHeight];
  };

  /** The part that scrolls most, besides the page itself. */
  const findPart = () => {
    let best;
    let most = 0;
    for (const node of document.body.querySelectorAll('*')) {
      const hidden = node.scrollHeight - node.clientHeight;
      const score = hidden * node.clientWidth * node.clientHeight;
      if (
        hidden > 1 &&
        score > most &&
        node !== root &&
        /auto|scroll/.test(getComputedStyle(node).overflowY)
      ) {
        best = node;
        most = score;
      }
    }
    return best;
  };
  const scrolled = (part = findPart()) => ({
    page: Math.round(root.scrollTop),
    part: Math.round(part?.scrollTop ?? 0),
  });

  const clamp = (value, size) => Math.min(size - 1, Math.max(0, value * size));
  const at = (x, y) => document.elementsFromPoint(clamp(x, innerWidth), clamp(y, innerHeight));
  /** How much two boxes cover each other, from 0 to 1. */
  const cover = ([ax, ay, aw, ah], [bx, by, bw, bh]) => {
    const width = Math.max(0, Math.min(ax + aw, bx + bw) - Math.max(ax, bx));
    const height = Math.max(0, Math.min(ay + ah, by + bh) - Math.max(ay, by));
    const both = width * height;
    return both / (aw * ah + bw * bh - both || 1);
  };

  /** What keeps an element in its place while the page scrolls, if anything does. */
  const fixedOf = (node) => {
    for (let entry = node; entry; entry = entry.parentElement) {
      if (getComputedStyle(entry).position === 'fixed') {
        return entry;
      }
    }
    return undefined;
  };

  /** The element that a mark is about, and what lies inside the mark. */
  const look = ({ x = 0, y = 0, width = 0, height = 0 }) => {
    const box = [x, y, width, height];
    const middle = at(x + width / 2, y + height / 2);
    const isSpot = width * height < SPOT;
    const near = isSpot
      ? middle.slice(0, 1)
      : [
          ...new Set(
            GRID.flatMap((fx) => GRID.flatMap((fy) => at(x + width * fx, y + height * fy))),
          ),
        ];
    let node = document.body;
    let best = 0;
    for (const entry of near) {
      const score = isSpot ? 1 : cover(box, boxOf(entry));
      if (score > best) {
        node = entry;
        best = score;
      }
    }
    const isInside = (entry) => {
      const [left, top, w, h] = boxOf(entry);
      const [cx, cy] = [left + w / 2, top + h / 2];
      return (
        entry !== node &&
        w * h > 0 &&
        w * h <= width * height &&
        cx >= x &&
        cy >= y &&
        cx <= x + width &&
        cy <= y + height
      );
    };
    const inside = isSpot ? [] : [...document.body.querySelectorAll(NAMED)].filter(isInside);
    const part = findPart();
    const fixed = fixedOf(node);
    return {
      ...scrolled(part),
      /** What is fixed over a part does not move with it, but a part in it does. */
      isInPart: part !== undefined && middle.includes(part) && (!fixed || fixed.contains(part)),
      isFixed: fixed !== undefined,
      element: describe(node),
      inside: inside.slice(0, MAX_INSIDE).map(describe),
    };
  };

  const isSeen = (node) => node.getClientRects().length > 0;
  const answers = {
    start: () => scrolled(),
    look,
    places: () => {
      listed = [...document.querySelectorAll(PLACES)].filter(isSeen).slice(0, MAX_PLACES);
      return { places: listed.map(describe) };
    },
    /** Shows one of the places, and tells where it is then. */
    show: ({ index }) => {
      const node = listed[index];
      if (!node?.isConnected) {
        return {};
      }
      node.scrollIntoView({ block: 'center', behavior: 'instant' });
      const [left, top, width, height] = boxOf(node);
      const x = Math.min(0.98, Math.max(0.02, left + width / 2));
      const y = Math.min(0.98, Math.max(0.02, top + height / 2));
      return { ...look({ x, y }), element: describe(node), x, y };
    },
    /** The wheel over the drawing, which lies over the page. */
    scroll: ({ x, y, by }) => {
      const canMove = (node) =>
        node === root ||
        (node.scrollHeight - node.clientHeight > 1 &&
          /auto|scroll/.test(getComputedStyle(node).overflowY) &&
          (by < 0
            ? node.scrollTop > 0
            : node.scrollTop < node.scrollHeight - node.clientHeight - 1));
      (at(x, y).find(canMove) ?? root).scrollBy({ top: by, behavior: 'instant' });
      return undefined;
    },
  };

  addEventListener(
    'scroll',
    () => {
      if (quiet === undefined) {
        tell({ params: { isMoving: true } });
      }
      clearTimeout(quiet);
      quiet = setTimeout(() => {
        quiet = undefined;
        tell({ params: { ...scrolled(), isMoving: false } });
      }, QUIET_MS);
    },
    true,
  );
  addEventListener('exhibit-mark', ({ detail: { id, params, reply } }) => {
    tell = reply;
    const answer = answers[params?.ask]?.(params);
    if (answer) {
      reply({ id, params: answer });
    }
  });
})();
