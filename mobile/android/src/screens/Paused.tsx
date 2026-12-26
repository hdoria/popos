import { Pressable, Text, View } from "react-native";

import { useStore } from "../app/Store";
import { Icon, Icons } from "../ui/Design";
import { t } from "../ui/L10n";
import { body, useTheme } from "../ui/Theme";

// That someone paused every agent, said to everyone and not only to who can resume them, where the page says it
// (Paused.swift): on the tabs as over its list of conversations (Sidebar.tsx), over the field (PostgresAgents.tsx
// ReplyLines), and by the agents that @ offers, over the routines and in the arrival (agents-off.ts).

/** On a tab: everyone reads it, and an administrator lets them go on. */
export function AgentsPaused() {
  const store = useStore();
  const T = useTheme();
  if (!store.paused) {
    return null;
  }
  return (
    <View
      style={{
        alignItems: "center",
        alignSelf: "stretch",
        backgroundColor: T.panel,
        borderRadius: 16,
        flexDirection: "row",
        gap: 8,
        minHeight: 44,
        paddingHorizontal: 14,
      }}
    >
      <Icon name={Icons.PauseCircle} size={18} color={T.warn} />
      <Text
        accessibilityLiveRegion="polite"
        style={[body(14, "semibold"), { color: T.text, flex: 1 }]}
      >
        {t("Agentes pausados")}
      </Text>
      {store.isAdmin && store.serves("pauseAgents") ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => store.launch(() => store.setPaused(false))}
          style={{ justifyContent: "center", minHeight: 44 }}
        >
          <Text style={[body(14, "bold"), { color: T.actionText }]}>
            {t("Retomar")}
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

interface Place {
  readonly conversationId: string;
  readonly threadRootId: string | null;
}

/** Over the field, when no reply comes to what is written there. */
export function PausedOver({ conversationId, threadRootId }: Place) {
  const store = useStore();
  const T = useTheme();
  if (!store.pausedOver(conversationId, threadRootId)) {
    return null;
  }
  const c = store.conversation(conversationId);
  const agent = c === null || c.isChannel ? null : store.agent(c.name);
  return (
    <Text
      accessibilityLiveRegion="polite"
      style={[
        body(14),
        { color: T.text2, paddingHorizontal: 16, paddingVertical: 8 },
      ]}
    >
      {agent === null
        ? t("Os agentes estão pausados agora.")
        : t(
            "Os agentes estão pausados. Suas mensagens para %@ ficam salvas, mas não vai ter resposta.",
            agent.name
          )}
    </Text>
  );
}

/** By the agents that @ offers, unless it is already said over the field, or it isn't the pause that stops them. */
export function PausedMention({ conversationId, threadRootId }: Place) {
  const store = useStore();
  const T = useTheme();
  if (
    !store.saysPaused ||
    store.pausedOver(conversationId, threadRootId)
  ) {
    return null;
  }
  return (
    <Text style={[body(13), { color: T.text2, paddingHorizontal: 16 }]}>
      {t("Os agentes estão pausados agora.")}
    </Text>
  );
}

/** Over the routines: none of them runs until the pause ends. */
export function PausedNow() {
  const store = useStore();
  const T = useTheme();
  if (!store.saysPaused) {
    return null;
  }
  return (
    <Text
      accessibilityLiveRegion="polite"
      style={[body(14), { color: T.text2 }]}
    >
      {t("Os agentes estão pausados agora.")}
    </Text>
  );
}
