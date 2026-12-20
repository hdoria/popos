// What a message may carry on a server whose data is in PostgreSQL: pictures and files sent with sendMessage,
// as ImageUpload and FileUpload (base64), kept in the database with the message. The page holds a message to
// these limits before sending it; the server refuses one over them before decoding anything.
export const MESSAGE_ATTACHMENTS = {
  count: 6, // pictures and files together
  bytes: 5 * 1024 * 1024, // each, once decoded
  total: 10 * 1024 * 1024 // all of one message's, once decoded
} as const

// The base64 text of `bytes` bytes, padded.
export const base64Length = (bytes: number): number => Math.ceil(bytes / 3) * 4

// The bytes a base64 text decodes to, from its length and padding alone.
export const decodedLength = (data: string): number => Math.floor((data.length * 3) / 4) - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0)
