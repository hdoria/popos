import { useCallback, useRef } from 'react';
import { Modal, View } from 'react-native';
import { useTheme } from '../ui/Theme';
import { WikiAddMenu, WikiScreen } from './Wiki';
import { FirstAgentBack, FirstAgentFlow } from './StartFirstAgent';

// What the Time tab shows from other parts of the app (the wiki is Wiki.kt's; the first agent, StartFirstAgent.kt's).

/** The Wiki part of the Time tab: WikiScreen(embedded: true) on the iPhone. */
export function TeamWikiPart() {
  return <WikiScreen embedded />;
}

/** The round "+" of the Wiki part: WikiAddMenu on the iPhone. */
export function TeamWikiAdd() {
  return <WikiAddMenu />;
}

/** The Tuca making a new agent with you: FirstAgentFlow, over everything (fullScreenCover on the iPhone). */
export function TeamMeeting({ done }: { done: () => void }) {
  const T = useTheme();
  // A Modal takes Android's back first: the agent being born hands its own back here, and it holds while it is being made.
  const birthBack = useRef<(() => void) | null>(null);
  const handBack = useCallback((b: (() => void) | null) => {
    birthBack.current = b;
  }, []);
  return (
    <Modal visible transparent={false} animationType="fade" statusBarTranslucent navigationBarTranslucent onRequestClose={() => (birthBack.current ?? done)()}>
      <View style={{ flex: 1, backgroundColor: T.bg }}>
        <FirstAgentBack.Provider value={handBack}>
          <FirstAgentFlow done={done} />
        </FirstAgentBack.Provider>
      </View>
    </Modal>
  );
}
