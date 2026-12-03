/* Derive every app identity asset from the original gold P used in the store listing. */
const Jimp = require('jimp-compact');
const path = require('path');

const ASSETS = path.join(__dirname, '..', 'assets');
const SIZE = 1024;
const BACKGROUND = 0x1c1d1eff;

function square(source, size, contentSize = size) {
  const content = source.clone().scaleToFit(contentSize, contentSize);
  return new Jimp(size, size, BACKGROUND).composite(
    content,
    Math.round((size - content.bitmap.width) / 2),
    Math.round((size - content.bitmap.height) / 2),
  );
}

async function generate() {
  // Keep this source separate from generated files so repeated runs are lossless.
  const source = await Jimp.read(path.join(ASSETS, 'brand', 'paymi-original-icon.png'));
  const icon = square(source, SIZE);

  // Android masks the outer part of the 108dp adaptive canvas. Extra padding
  // keeps the entire P inside the central 66dp safe circle, including its stem.
  const foreground = square(source, SIZE, 768);
  const monochrome = foreground.clone();
  monochrome.scan(0, 0, SIZE, SIZE, function (x, y, index) {
    const data = this.bitmap.data;
    // The source has a neutral charcoal background and a saturated gold mark.
    // Convert that mark to an alpha mask; an opaque grayscale square would
    // become a solid tile when Android applies the user's themed-icon color.
    const gold = data[index] - data[index + 2];
    const insideMarkArea = x > SIZE * 0.2 && x < SIZE * 0.8 &&
      y > SIZE * 0.2 && y < SIZE * 0.8;
    const alpha = insideMarkArea ? Math.round(Math.max(0, Math.min(1, (gold - 4) / 32)) * 255) : 0;
    data[index] = 255;
    data[index + 1] = 255;
    data[index + 2] = 255;
    data[index + 3] = alpha;
  });

  for (const [name, image] of [
    ['icon.png', icon],
    ['splash-icon.png', icon],
    ['android-icon-foreground.png', foreground],
    ['android-icon-monochrome.png', monochrome],
    ['favicon.png', icon.clone().resize(48, 48)],
  ]) {
    await image.writeAsync(path.join(ASSETS, 'images', name));
    console.log(`Generated ${name}`);
  }
}

generate().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
