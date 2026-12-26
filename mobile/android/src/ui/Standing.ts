import { useRef } from 'react';
import { Standing } from '../core/Standing';

/**
 * Whether a tap was meant for this card. `among`: what it is in a list with, so a tap meant for the one that was in its
 * place decides nothing.
 */
export function useStanding(among: string): () => boolean {
  const standing = useRef(new Standing()).current;
  standing.seen(among, performance.now());
  return () => standing.takes(performance.now());
}
