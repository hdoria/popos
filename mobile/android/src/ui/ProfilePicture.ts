import { ImageManipulator, SaveFormat } from "expo-image-manipulator";
import { launchImageLibraryAsync } from "expo-image-picker";

// As the page makes it (src/renderer/src/picture-file.ts): a small square, under what the server takes.
const SIDE = 128;
const MAX_CHARS = 40_000;
const QUALITIES = [0.85, 0.7, 0.5, 0.3];

/** A photo as a person's picture: its middle, square, as a data URL. Null when it can't be made one. */
const squared = async (uri: string): Promise<string | null> => {
  const photo = await ImageManipulator.manipulate(uri).renderAsync();
  const { height, width } = photo;
  const side = Math.min(width, height);
  const small = await ImageManipulator.manipulate(photo)
    .crop({
      height: side,
      originX: Math.floor((width - side) / 2),
      originY: Math.floor((height - side) / 2),
      width: side,
    })
    .resize({ height: SIDE, width: SIDE })
    .renderAsync();
  photo.release();
  try {
    for (const compress of QUALITIES) {
      // WebP keeps what is transparent.
      // oxlint-disable-next-line no-await-in-loop -- the next quality only when this one is too big
      const { base64 } = await small.saveAsync({
        base64: true,
        compress,
        format: SaveFormat.WEBP,
      });
      const picture = `data:image/webp;base64,${base64 ?? ""}`;
      if (base64 && picture.length <= MAX_CHARS) {
        return picture;
      }
    }
    return null;
  } finally {
    small.release();
  }
};

/** A picture chosen on this phone. Undefined: none was chosen. Null: the one chosen can't be used. */
export const choosePicture = async (): Promise<string | null | undefined> => {
  try {
    const chosen = await launchImageLibraryAsync({
      base64: false,
      exif: false,
      mediaTypes: ["images"],
      quality: 1,
    });
    const [photo] = chosen.assets ?? [];
    return photo === undefined ? undefined : await squared(photo.uri);
  } catch {
    return null;
  }
};
