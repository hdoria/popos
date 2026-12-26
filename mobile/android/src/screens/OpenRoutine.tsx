import { useState } from 'react';
import { useStore, type Store } from '../app/Store';
import type { Routine } from '../core/Models';
import { RoutineEditor } from './RoutineEditor';
import { RoutineSourcesSheet } from './RoutineSources';

/** A routine opens to be changed, or, for whoever can't, to say what it can look up. */
export const opens = (store: Store, r: Routine): boolean => store.canEdit(r) || store.servesSources;

export function OpenRoutine({ routine, onDismiss }: { routine: Routine; onDismiss: () => void }) {
  const store = useStore();
  // As it opened: a form isn't swapped for another screen under whoever is writing in it.
  const [edits] = useState(() => store.canEdit(routine));
  return edits ? <RoutineEditor existing={routine} onDismiss={onDismiss} /> : <RoutineSourcesSheet routine={routine} onDismiss={onDismiss} />;
}
