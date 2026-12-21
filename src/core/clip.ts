export const NAME_CHARACTERS = 120
export const NAME_BYTES = 200

// At most `chars` characters and `bytes` bytes, never cutting a character in two.
export function clip(s: string, chars: number = NAME_CHARACTERS, bytes: number = NAME_BYTES): string {
  let out = [...s].slice(0, chars).join('')
  while (Buffer.byteLength(out) > bytes) out = [...out].slice(0, -1).join('')
  return out.trim()
}
