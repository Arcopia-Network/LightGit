import { createHash } from 'node:crypto';

/** GitHub-style 5×5 symmetric identicon (SVG) */
export function identiconSvg(seed: string, size = 120): string {
  const hash = createHash('md5').update(seed).digest();
  const hue = Math.round(((hash[0] as number) / 255) * 360);
  const sat = 45 + Math.round(((hash[1] as number) / 255) * 20);
  const light = 50 + Math.round(((hash[2] as number) / 255) * 12);
  const color = `hsl(${hue} ${sat}% ${light}%)`;
  const cell = size / 6;
  const pad = cell / 2;
  const rects: string[] = [];
  for (let y = 0; y < 5; y += 1) {
    for (let x = 0; x < 3; x += 1) {
      const bit = ((hash[(y * 3 + x) % 16] as number) >> (x + y)) & 1;
      if (!bit) continue;
      const xs = x === 2 ? [2] : [x, 4 - x];
      for (const cx of xs) {
        rects.push(
          `<rect x="${pad + cx * cell}" y="${pad + y * cell}" width="${cell}" height="${cell}" fill="${color}"/>`,
        );
      }
    }
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}"><rect width="100%" height="100%" fill="#f0f0f3"/>${rects.join('')}</svg>`;
}
