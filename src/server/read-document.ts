// One file or link. The server uses the public page reader's guarded fetch.
import { DestinationError, safeFetch } from '../core/safe-fetch'
import { extractFile, extractPublicPage } from '../core/wiki-extract'
import type { ReadRequest } from './document-reader'
import { readOne } from './reader-process'
import { publicAddress } from '../shared/public-address'

const isAsked = (request: unknown): request is ReadRequest => typeof request === 'object' && request !== null && ('url' in request || 'name' in request)

export async function read(request: ReadRequest): Promise<unknown> {
  if ('url' in request) {
    const { url, destinations } = request
    try {
      // The same addresses a connector may reach.
      return await extractPublicPage(url, safeFetch({ blocked: (ip) => !publicAddress(ip), standardPortsOnly: true, destinations }))
    } catch (error) {
      if (error instanceof DestinationError) {
        return { blocked: error.place }
      }
      throw error
    }
  }
  const { name, data } = request
  return extractFile(name, Buffer.from(data.buffer, data.byteOffset, data.byteLength))
}

// Only document-reader.ts starts this file, and says what to read.
void readOne(async (request) => isAsked(request) ? await read(request) : undefined)
