// A person's own picture, beside their name wherever they show: an inline image only (never an address
// to fetch, so a picture can't tell anyone who looked at it), square and small. The app shrinks a picked
// photo to 128 px before it gets here; the cap guards anything handed to the API.
const IMAGE = /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/
export const PERSON_PICTURE_MAX_CHARS = 40_000

export const isPersonPicture = (value: unknown): value is string => typeof value === 'string' && value.length <= PERSON_PICTURE_MAX_CHARS && IMAGE.test(value)

// The first bytes each kind of picture starts with, and where (a WebP is RIFF, its size, then WEBP).
const HEADS: Record<string, { at: number; bytes: number[] }[]> = {
  png: [{ at: 0, bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] }],
  jpeg: [{ at: 0, bytes: [0xff, 0xd8, 0xff] }],
  webp: [
    { at: 0, bytes: [0x52, 0x49, 0x46, 0x46] },
    { at: 8, bytes: [0x57, 0x45, 0x42, 0x50] }
  ]
}

// A person picture whose bytes are the kind its data URL says: a server keeps only these, so text or a file of
// another kind under an image's name never reaches anyone's page. Only the head is decoded.
export function isPersonPictureContent(value: unknown): value is string {
  if (!isPersonPicture(value)) return false
  const [, kind = '', data = ''] = /^data:image\/([a-z]+);base64,(.*)$/.exec(value) ?? []
  if (data.length % 4 !== 0) return false
  let head: string
  try {
    head = atob(data.slice(0, 24))
  } catch {
    return false
  }
  return (HEADS[kind] ?? []).length > 0 && HEADS[kind]!.every(({ at, bytes }) => bytes.every((b, k) => head.charCodeAt(at + k) === b))
}
