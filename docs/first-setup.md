# The first setup

A new installation on PostgreSQL has no agent and no AI. The first time its owner opens the app, the setup covers the whole window and asks one question at a time.

1. **What the first agent does.** Support, sales, people or projects, with a name already filled in. **Continue** makes the agent with that job's instructions and role, the same ones as in [Making an agent](postgres-agents.md#making-an-agent).
2. **Who talks to it.** The answer decides which AI to connect:
   - **The team** asks for a provider's API key, which answers everyone.
   - **Just me, for now** opens the owner's subscription. The screen says before the choice that the agent won't answer the team until the owner opens the account to everyone. Who a subscription answers doesn't change here ([ADR 0012](adr/0012-assinaturas.md)).
3. **The conversation.** When the AI is connected, the setup closes and the agent's conversation opens with three questions about its job. One click sends a question.

The screens are in `src/renderer/src/components/FirstSetup.tsx`, and the questions are in `src/shared/starter-questions.ts`. The questions also show in any empty conversation with an agent whose role is still a template's, for whoever manages agents, while an AI is connected, and for someone an invite just brought, when the agent answers them. If the AI is someone's own subscription, a question sent by anyone else gets the usual refusal.

## Who sees it

Only the owner, and only while something is missing. The server decides from what the database holds, not from a flag the page sends (`src/shared/first-setup.ts`):

| Installation | What the owner sees |
| --- | --- |
| No agent and no AI, now or before | The setup, at the first question |
| The first agent was made in the setup, and no AI yet | The setup, at the second question |
| An agent or an AI that came another way | Nothing |
| An agent and an AI | Nothing, from then on |

An archived or deleted agent still counts. So does an AI that someone removed, or one that only its answers show. So a finished setup doesn't open again. An installation used only for chat, with no agent and no AI until now, does open it, and its owner can skip it.

Any AI connected to the installation ends it, even another administrator's own subscription, which doesn't answer the owner.

An installation whose server has `TUCANO_OPENAI_API_KEY` already has an AI, so it doesn't show the setup.

## Leaving and coming back

**Skip** and **Connect later** open the app. Above the owner's conversations, a notice says what is missing, and **Continue** opens the setup at that point. The notice goes away when nothing is missing.

The choice is kept with the owner's preferences (`people.prefs.firstSetup`), so it holds after a reload and on another device. The step comes from the database, so a second tab or device goes on from the same place. The agent's conversation opens behind the second question, so a page that reloads while the owner signs in to an AI elsewhere comes back to it. If two of them make the first agent at the same time, the server makes one and gives both the same agent.

## Whoever was invited

Someone who joins with an invite lands in the first channel they see, with a card over it (`src/renderer/src/components/ArrivalCard.tsx`). Someone whose invite gives no channel has no card. The card says who invited them and lists the agents that answer them, up to four, each with a button that opens its conversation. The server decides which agents those are (`src/core/postgres/arrival.ts`):

- The agent is released, and this person sees it and may talk to it.
- The AI it uses answers this person. An agent on its owner's own subscription isn't listed for the rest of the team.

The monthly AI limit isn't checked here. An agent stays in the list when the month's limit is used up, and says so when asked.

When no agent answers them, the card says so and offers a conversation with whoever invited them. If that is a member, who can't connect an AI, or someone who is gone, it offers the owner instead. The list changes by itself when an agent, its AI or what people may do changes.

The card goes away for good once they write something, in any conversation, or close it. That is kept with the invite in their preferences (`people.prefs.onboarding.guest.landed`), so it holds on another device. A card already open there goes the next time the page loads or the list is read again. The owner never sees it, and neither does anyone who joined before and already wrote something.

## Methods

| Method | What it does |
| --- | --- |
| `firstSetup` | What is missing. `null` for everyone but the owner, and when nothing is missing |
| `putOffFirstSetup` | Puts it off or takes it up again. Refused for everyone but the owner |
| `createAgent` with `first: true` | Makes the first agent, or returns the one already there. Refused for everyone but the owner |
| `arrival` | The agents that answer someone an invite just brought, and who invited them. `null` for everyone else |
| `endArrival` | Closes the card for good. Changes nothing for someone who has none |

This is the only introduction in PopOS. The one Tucano opens (`Intro.tsx`) never opens, and nothing offers it: its file stays as Tucano wrote it, to keep merging cleanly, and the mini-apps still use its `useDark`.
