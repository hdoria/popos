import { L } from '../../shared/lang'
import { isPersonPicture } from '../../shared/person-picture'
import { isWorkspacePicture } from '../../shared/workspace-picture'

const SIDE = 128
const QUALITY = 0.85
const LOWER_QUALITIES = [0.7, 0.5, 0.3]

// The same square goes to a person, an agent or a workspace, so it meets the shortest of their limits.
const fits = (picture: string): boolean => isPersonPicture(picture) && isWorkspacePicture(picture)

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
  // A browser that can't write WebP (Safari) answers a PNG without a word. A drawing in PNG fits and keeps what
  // it has transparent; a photo doesn't fit.
  const written = canvas.toDataURL('image/webp', QUALITY)
  if (fits(written)) {
    return written
  }
  // Every browser writes JPEG, which has no transparency: white goes behind, or what is transparent turns black.
  context.globalCompositeOperation = 'destination-over'
  context.fillStyle = '#ffffff'
  context.fillRect(0, 0, SIDE, SIDE)
  for (const quality of [QUALITY, ...LOWER_QUALITIES]) {
    const jpeg = canvas.toDataURL('image/jpeg', quality)
    if (fits(jpeg)) {
      return jpeg
    }
  }
  throw new PictureWontFitError(L('ui.pictureFile.iCouldntUseThatImageTryAnother'))
}
