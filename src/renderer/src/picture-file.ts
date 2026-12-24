import { L } from '../../shared/lang'
import { isPersonPicture } from '../../shared/person-picture'

const SIDE = 128
// The first one is what a photo gets; the others are for the rare one that comes out too long.
const QUALITIES = [0.85, 0.7, 0.5, 0.3]

// The picture opened, and no way of writing it was short enough. Its message is for the person.
export class PictureWontFitError extends Error {
  override name = 'PictureWontFitError'
}

// A picked photo as a square of 128 px, cut from its middle: enough for any place a face shows, and
// small enough to travel with every snapshot (an agent's picture, a person's).
export async function squarePicture(file: File): Promise<string> {
  const image = await createImageBitmap(file)
  const side = Math.min(image.width, image.height)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = SIDE
  const context = canvas.getContext('2d')!
  context.drawImage(image, (image.width - side) / 2, (image.height - side) / 2, side, side, 0, 0, SIDE, SIDE)
  image.close()
  // A browser that can't write WebP (Safari) answers a PNG without a word, and a photo in PNG is too long for
  // the server. JPEG is written everywhere but has no transparency, so white goes behind the picture: left
  // alone, what is transparent would turn black.
  const webp = canvas.toDataURL('image/webp').startsWith('data:image/webp;')
  if (!webp) {
    context.globalCompositeOperation = 'destination-over'
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, SIDE, SIDE)
  }
  for (const quality of QUALITIES) {
    const picture = canvas.toDataURL(webp ? 'image/webp' : 'image/jpeg', quality)
    if (isPersonPicture(picture)) {
      return picture
    }
  }
  throw new PictureWontFitError(L('ui.pictureFile.iCouldntUseThatImageTryAnother'))
}
