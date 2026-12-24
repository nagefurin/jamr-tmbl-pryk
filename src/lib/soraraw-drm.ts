/**
 * SoraRaw image restoration.
 *
 * Algorithm ported from HakuNeko/Haruneko's SoraRaw connector:
 * https://github.com/manga-download/haruneko (Unlicense).
 * Kept isolated so source changes do not affect local-file reading.
 */

type Tile = { x: number; y: number; width: number; height: number };
type Transform = { rot: number; flipH: boolean; flipV: boolean };
type Move = { src: number; transform: Transform };

function nextFloat(rng: Iterator<number>): number {
  return Number(rng.next().value ?? 0);
}

function shuffle<T>(values: T[], rng: Iterator<number>): T[] {
  for (let source = values.length - 1; source > 0; source--) {
    const target = Math.floor(nextFloat(rng) * (source + 1));
    [values[source], values[target]] = [values[target], values[source]];
  }
  return values;
}

function* mulberry32(seed: number): Generator<number, never, never> {
  for (let state = seed >>> 0; ;) {
    state = (state + 0x6D2B79F5) | 0;
    let result = Math.imul(state ^ (state >>> 15), state | 1);
    result ^= Math.imul(result ^ (result >>> 7), result | 61) + result;
    yield ((result ^ (result >>> 14)) >>> 0);
  }
}

function* soraRc4(seed: string): Generator<number, never, never> {
  const state = Array.from({ length: 256 }, (_, index) => index);
  let i = 0;
  let j = 0;
  const key = new Uint8Array(Math.min(seed.length, 256) || 1);
  let smear = 0;
  for (let k = 0; k < seed.length; k++) {
    const index = k & 255;
    smear ^= key[index] * 19;
    key[index] = (smear + seed.charCodeAt(k)) & 255;
  }

  let currentJ = 0;
  for (let k = 0; k < 256; k++) {
    currentJ = (currentJ + state[k] + key[k % key.length]) & 255;
    [state[k], state[currentJ]] = [state[currentJ], state[k]];
  }

  function randomBytes(count: number): number {
    let value = 0;
    for (let n = 0; n < count; n++) {
      i = (i + 1) & 255;
      const t = state[i];
      j = (j + t) & 255;
      const s = state[j];
      state[i] = s;
      state[j] = t;
      value = value * 256 + state[(s + t) & 255];
    }
    return value;
  }

  randomBytes(256);
  for (;;) {
    let n = randomBytes(6);
    let divisor = 256 ** 6;
    let extra = 0;
    while (n < 2 ** 52) {
      n = (n + extra) * 256;
      divisor *= 256;
      extra = randomBytes(1);
    }
    while (n >= 2 ** 53) {
      n /= 2;
      divisor /= 2;
      extra = extra >>> 1;
    }
    yield (n + extra) / divisor;
  }
}

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function tokenizedDescramble(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  chapterId: string,
  token: string
): Promise<Uint8ClampedArray> {
  function split(total: number, rng: Iterator<number>): number[] {
    let count = Math.max(1, Math.round(total / 222));
    while (Math.floor(total / count) > 259) count++;
    while (Math.floor(total / count) < 185 && count > 1) count--;
    const base = Math.floor(total / count);
    const remainder = total - base * count;
    const sizes = Array.from({ length: count }, (_, index) => base + (index < remainder ? 1 : 0));
    return shuffle(sizes, rng);
  }

  function makeTransform(rng: Iterator<number>, swap: boolean, square: boolean): Transform {
    const value = nextFloat(rng);
    const rot = swap ? (value < 0.5 ? 1 : 3) : square ? Math.floor(value * 4) : value < 0.5 ? 0 : 2;
    return { rot, flipH: nextFloat(rng) < 0.5, flipV: nextFloat(rng) < 0.5 };
  }

  function draw(sourcePixels: Uint8ClampedArray, sourceWidth: number, source: Tile, output: Uint8ClampedArray, destination: Tile, tf: Transform): void {
    const matrix = [[1, 0, 0, 1], [0, 1, -1, 0], [-1, 0, 0, -1], [0, -1, 1, 0]][tf.rot];
    const odd = tf.rot % 2 === 1;
    const outputWidth = odd ? source.height : source.width;
    const outputHeight = odd ? source.width : source.height;
    const sx = tf.flipH ? -1 : 1;
    const sy = tf.flipV ? -1 : 1;
    const a00 = matrix[0] * sx;
    const a01 = matrix[1] * sy;
    const a10 = matrix[2] * sx;
    const a11 = matrix[3] * sy;
    const t2x = tf.flipH ? outputWidth : 0;
    const t2y = tf.flipV ? outputHeight : 0;
    const rotations = [[0, 0], [0, outputWidth], [outputWidth, outputHeight], [outputHeight, 0]];
    const t1x = rotations[tf.rot][0];
    const t1y = rotations[tf.rot][1];
    const bx = matrix[0] * t2x + matrix[1] * t2y + t1x + (a00 + a01 < 0 ? -1 : 0);
    const by = matrix[2] * t2x + matrix[3] * t2y + t1y + (a10 + a11 < 0 ? -1 : 0);

    for (let y = 0; y < source.height; y++) {
      for (let x = 0; x < source.width; x++) {
        const ox = a00 * x + a01 * y + bx;
        const oy = a10 * x + a11 * y + by;
        if (ox >= 0 && ox < outputWidth && oy >= 0 && oy < outputHeight) {
          const from = ((source.y + y) * sourceWidth + source.x + x) * 4;
          const to = ((destination.y + oy) * sourceWidth + destination.x + ox) * 4;
          for (let channel = 0; channel < 4; channel++) output[to + channel] = sourcePixels[from + channel];
        }
      }
    }
  }

  const hmacKey = await crypto.subtle.importKey(
    "raw", new TextEncoder().encode(token), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]
  );
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", hmacKey, new TextEncoder().encode(chapterId)));
  const key = bytesToHex(signature);
  const splitRng = soraRc4(key);
  const columns = split(width, splitRng);
  const rows = split(height, splitRng);
  const tiles: Tile[] = [];
  let y = 0;
  for (const tileHeight of rows) {
    let x = 0;
    for (const tileWidth of columns) {
      tiles.push({ x, y, width: tileWidth, height: tileHeight });
      x += tileWidth;
    }
    y += tileHeight;
  }

  const classes = new Map<string, number[]>();
  tiles.forEach((tile, index) => {
    const size = tile.width + "x" + tile.height;
    if (!classes.has(size)) classes.set(size, []);
    classes.get(size)!.push(index);
  });

  const moves = new Map<number, Move>();
  const done = new Set<string>();
  for (const [size, members] of classes) {
    if (done.has(size)) continue;
    done.add(size);
    const [tileWidth, tileHeight] = size.split("x").map(Number);
    const square = tileWidth === tileHeight;
    const partnerSize = tileHeight + "x" + tileWidth;
    const partner = partnerSize === size ? undefined : classes.get(partnerSize);
    if (!partner) {
      const order = shuffle([...members], soraRc4(key + "|perm|" + size));
      order.forEach((source, index) => {
        const slot = members[index];
        moves.set(slot, { src: source, transform: makeTransform(soraRc4(key + "|tf|self|" + size + "|" + index), false, square) });
      });
      continue;
    }

    done.add(partnerSize);
    const pairRng = soraRc4(key + "|pair|" + size + "|" + partnerSize);
    const sideA = shuffle([...members], pairRng);
    const sideB = shuffle([...partner], pairRng);
    const count = Math.min(sideA.length, sideB.length);
    for (let index = 0; index < count; index++) {
      moves.set(sideA[index], {
        src: sideB[index],
        transform: makeTransform(soraRc4(key + "|tf|AtoB|" + size + "|" + index), true, false)
      });
      moves.set(sideB[index], {
        src: sideA[index],
        transform: makeTransform(soraRc4(key + "|tf|BtoA|" + partnerSize + "|" + index), true, false)
      });
    }

    const restA = sideA.slice(count);
    const restB = sideB.slice(count);
    const assignRest = (rest: number[], side: string, label: string) => {
      const order = shuffle([...rest], soraRc4(key + "|perm|" + side + "|" + label));
      order.forEach((source, index) => {
        const slot = rest[index];
        moves.set(slot, {
          src: source,
          transform: makeTransform(soraRc4(key + "|tf|" + side + "|" + label + "|" + index), false, square)
        });
      });
    };
    assignRest(restA, "A", size);
    assignRest(restB, "B", partnerSize);
  }

  const output = new Uint8ClampedArray(pixels.length).fill(255);
  for (const [slot, move] of moves) draw(pixels, width, tiles[move.src], output, tiles[slot], move.transform);
  return output;
}

async function descrambleCanva2(
  pixels: Uint8ClampedArray,
  width: number,
  height: number,
  chapterId: string
): Promise<Uint8ClampedArray> {
  function draw(sourcePixels: Uint8ClampedArray, sourceWidth: number, source: Tile, output: Uint8ClampedArray, destination: Tile, rotation: number): void {
    const tileWidth = destination.width;
    const tileHeight = destination.height;
    for (let row = 0; row < tileHeight; row++) {
      for (let column = 0; column < tileWidth; column++) {
        let y = 0;
        let x = 0;
        switch (rotation) {
          case 1: y = column; x = tileHeight - 1 - row; break;
          case 2: y = tileHeight - 1 - row; x = tileWidth - 1 - column; break;
          case 3: y = tileWidth - 1 - column; x = row; break;
          default: y = row; x = column; break;
        }
        const sourceIndex = ((source.y + row) * sourceWidth + source.x + column) * 4;
        const destinationIndex = ((destination.y + y) * sourceWidth + destination.x + x) * 4;
        for (let channel = 0; channel < 4; channel++) output[destinationIndex + channel] = sourcePixels[sourceIndex + channel];
      }
    }
  }

  const grid = 8;
  const salt = "6a0248ad1ca4208275aed64d336e81595ecb149422a8e621f70e23b9f01b9c1c";
  const encoder = new TextEncoder();
  const firstHash = bytesToHex(new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(chapterId + salt))));
  const secondHash = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", encoder.encode(firstHash + ":nxn:" + grid + ":" + width + "x" + height)
  ));
  const seed = new DataView(secondHash.buffer, secondHash.byteOffset, secondHash.byteLength).getInt32(0, false);
  const rng = (function* () {
    const source = mulberry32(seed);
    for (;;) yield source.next().value / 2 ** 32;
  })();

  const tileWidth = Math.floor(width / grid);
  const tileHeight = Math.floor(height / grid);
  const extraWidth = width - tileWidth * grid;
  const extraHeight = height - tileHeight * grid;
  const tiles: Tile[] = [];
  let currentY = 0;
  for (let row = 0; row < grid; row++) {
    const currentHeight = row < extraHeight ? tileHeight + 1 : tileHeight;
    let currentX = 0;
    for (let column = 0; column < grid; column++) {
      const currentWidth = column < extraWidth ? tileWidth + 1 : tileWidth;
      tiles.push({ x: currentX, y: currentY, width: currentWidth, height: currentHeight });
      currentX += currentWidth;
    }
    currentY += currentHeight;
  }

  const classes = new Map<string, number[]>();
  tiles.forEach((tile, index) => {
    const key = tile.width + "," + tile.height;
    if (!classes.has(key)) classes.set(key, []);
    classes.get(key)!.push(index);
  });

  const sources = new Map<string, number[]>();
  const rotations = new Map<string, number[]>();
  for (const [key, members] of classes) {
    const [tw, th] = key.split(",").map(Number);
    const order = shuffle([...members], rng);
    sources.set(key, order);
    const rotationList: number[] = [];
    for (let index = 0; index < order.length; index++) {
      if (tw === th) rotationList.push(Math.floor(nextFloat(rng) * 4));
      else rotationList.push(nextFloat(rng) < 0.5 ? 0 : 2);
    }
    rotations.set(key, rotationList);
  }

  const output = new Uint8ClampedArray(pixels.length);
  const positions = new Map<string, number>();
  tiles.forEach((destination) => {
    const key = destination.width + "," + destination.height;
    const position = positions.get(key) || 0;
    positions.set(key, position + 1);
    const sourceIndex = sources.get(key)![position];
    const source = tiles[sourceIndex];
    const rotation = rotations.get(key)![position];
    draw(pixels, width, source, output, destination, rotation);
  });
  return output;
}

export async function restoreSoraRawImage(
  blob: Blob,
  mode: "canva" | "canva2",
  chapterId: string,
  token?: string
): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const canvas = document.createElement("canvas");
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    const context = canvas.getContext("2d", { willReadFrequently: true });
    if (!context) throw new Error("Could not create SoraRaw image canvas");
    context.drawImage(bitmap, 0, 0);
    const frame = context.getImageData(0, 0, canvas.width, canvas.height);
    const pixels = mode === "canva"
      ? await tokenizedDescramble(frame.data, canvas.width, canvas.height, chapterId, token || "")
      : await descrambleCanva2(frame.data, canvas.width, canvas.height, chapterId);
    context.putImageData(new ImageData(pixels, canvas.width, canvas.height), 0, 0);
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not encode restored SoraRaw image")), "image/png");
    });
  } finally {
    bitmap.close();
  }
}
