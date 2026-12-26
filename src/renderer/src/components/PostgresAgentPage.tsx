// An agent's page on PostgreSQL (#203, #286), for whoever manages agents: what
// it is, changed right here (AgentProfile.tsx), who may talk to it and what it
// reaches, each with a way to the screen that settles it. It asks only what those screens already ask, so the server leaves out
// here what it leaves out there: a closed channel, a folder or a routine the
// reader doesn't see. People, connected services and WhatsApp are the owner's
// and the admins'.
import { useEffect, useId } from "react";
import type { ReactNode } from "react";

import { seesAgent, withTeams } from "../../../shared/access";
import type { Permission } from "../../../shared/administration";
import { missingFor } from "../../../shared/agents";
import type { ConnectionsView } from "../../../shared/connections";
import { agentMay } from "../../../shared/doc-access";
import type { DocsTree } from "../../../shared/docs";
import { L } from "../../../shared/lang";
import type { PeopleAndRoles } from "../../../shared/people-view";
import type { Agent, Person } from "../../../shared/types";
import { SEARCH_SERVICE } from "../../../shared/web-search";
import type { WebSearchSettings } from "../../../shared/web-search";
import { ALL_CHATS } from "../../../shared/whatsapp";
import type { WhatsAppState } from "../../../shared/whatsapp";
import {
  dropSettled,
  editAgent,
  editsStanding,
  fieldsOf,
  useAgentEdits,
} from "../agent-edits";
import type { AgentEdits } from "../agent-edits";
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { serves } from "../served";
import { agentById, initials, navigate, useStore, youPerson } from "../store";
import {
  Answered,
  NoAnswerCame,
  OneVoice,
  Place,
  useAnswer,
} from "./agent-answer";
import { AgentMemories } from "./AgentMemories";
import { OpenRow, PickList, usePickRows } from "./AgentPicks";
import type { AgentPickRows } from "./AgentPicks";
import {
  AgentHead,
  AgentProfile,
  ArchivedNote,
  SaveEdits,
} from "./AgentProfile";
import { useDocs } from "./docs/useDocs";
import { Card, Page, Tabs, Toggle, useTab } from "./Pages";
import { PersonAvatar } from "./PersonPicture";
import { routineWords } from "./routines-view";

import "../postgres-agents.css";

const readPeople = async (): Promise<PeopleAndRoles> =>
  await call("peopleAndRoles");
const readServices = async (): Promise<ConnectionsView> =>
  await call("connections");
const readNumbers = async (): Promise<WhatsAppState> =>
  await call("whatsappState");
const readSearch = async (): Promise<WebSearchSettings> =>
  await call("webSearch");

interface Row {
  id: string;
  name: string;
  note?: string;
  onOpen: () => void;
}

const Rows = ({ empty, rows }: { empty: string; rows: Row[] }): ReactNode =>
  rows.length === 0 ? (
    <p className="muted small">{empty}</p>
  ) : (
    <div className="table">
      {rows.map((row) => (
        <OpenRow
          key={row.id}
          name={row.name}
          note={row.note}
          onOpen={() => {
            row.onOpen();
          }}
        />
      ))}
    </div>
  );

// Three cards open the same screen: `of` tells them apart to who only hears.
const Settle = ({
  of,
  onClick,
  to,
}: {
  of?: string;
  onClick: () => void;
  to: string;
}): ReactNode => {
  const label = L("ui.agentPage.open", { place: to });
  return (
    <button
      aria-label={of === undefined ? label : `${label}: ${of}`}
      className="btn btn--ghost btn--sm"
      onClick={onClick}
      type="button"
    >
      {label}
    </button>
  );
};

const toPeople = (): void => {
  navigate({ kind: "people" });
};

// The people who reach it now: they see the agent, with what their teams add,
// and may write to agents. In test, whoever manages agents and sees it.
const PeopleOfAgent = ({
  agent,
  people,
}: {
  agent: Agent;
  people: Person[];
}): ReactNode => {
  const answer = useAnswer(readPeople, people);
  const agents = useStore((s) => s.agents);
  const held = new Map(
    answer.value?.people.map((p) => [p.id, p.permissions ?? []])
  );
  const testing = agent.testing === true;
  const reaches = (holds: Permission[]): boolean =>
    testing
      ? holds.includes("manage_agents")
      : missingFor("channel", holds).length === 0;
  const reach = people.filter(
    (p) =>
      seesAgent(withTeams(p), agents, agent.id) && reaches(held.get(p.id) ?? [])
  );
  return (
    <Card
      action={
        <Settle
          of={L("ui.peopleRoles.people")}
          onClick={toPeople}
          to={L("ui.peopleRoles.title")}
        />
      }
      lead={L(testing ? "ui.agentTest.peopleLead" : "ui.agentPage.peopleLead")}
      title={L("ui.peopleRoles.people")}
    >
      <Answered answer={answer} name={L("ui.peopleRoles.people")}>
        {() => (
          <ul className="agent-page__people">
            {reach.map((p) => (
              <li key={p.id}>
                <PersonAvatar id={p.id} initials={initials(p.name)} size={22} />
                <span>{p.name}</span>
                {!testing &&
                  missingFor("dm", held.get(p.id) ?? []).length > 0 && (
                    <span className="muted small">
                      {L("ui.agentPage.channelsOnly")}
                    </span>
                  )}
              </li>
            ))}
          </ul>
        )}
      </Answered>
    </Card>
  );
};

// The server calls no archived agent, whoever sees it.
const WhoCalls = ({
  agent,
  people,
}: {
  agent: Agent;
  people: Person[];
}): ReactNode =>
  agent.archived ? (
    <Card title={L("ui.peopleRoles.people")}>
      <p className="muted small">{L("ui.agentPage.archivedPeople")}</p>
    </Card>
  ) : (
    <PeopleOfAgent agent={agent} people={people} />
  );

const ServicesOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const answer = useAnswer(
    readServices,
    useStore((s) => s.connectionsRev)
  );
  const rows = (answer.value?.connections ?? []).flatMap((c): Row[] => {
    const level = c.access.find((a) => a.agentId === agent.id)?.level;
    if (level === undefined) {
      return [];
    }
    const may = L(
      level === "write"
        ? "ui.connections.levelWrite"
        : "ui.connections.levelRead"
    );
    return [
      {
        id: c.id,
        name: c.name,
        note:
          c.state === "ready" ? may : `${may} · ${L("ui.agentPage.stopped")}`,
        onOpen: toPeople,
      },
    ];
  });
  return (
    <Card
      action={
        <Settle
          of={L("ui.connections.title")}
          onClick={toPeople}
          to={L("ui.peopleRoles.title")}
        />
      }
      title={L("ui.connections.title")}
    >
      <Answered answer={answer} name={L("ui.connections.title")}>
        {() => <Rows empty={L("ui.agentPage.noServices")} rows={rows} />}
      </Answered>
    </Card>
  );
};

const NumbersOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const answer = useAnswer(
    readNumbers,
    useStore((s) => s.whatsappRev)
  );
  const rows = (answer.value?.numbers ?? []).flatMap((n): Row[] => {
    const mine = n.access.filter((a) => a.agentId === agent.id);
    if (mine.length === 0) {
      return [];
    }
    return [
      {
        id: n.id,
        name: n.name,
        note: mine.some((a) => a.chat === ALL_CHATS)
          ? L("ui.whatsAppParts.everyConversation")
          : L("ui.agentPage.conversations", { count: mine.length }),
        onOpen: toPeople,
      },
    ];
  });
  return (
    <Card
      action={
        <Settle
          of="WhatsApp"
          onClick={toPeople}
          to={L("ui.peopleRoles.title")}
        />
      }
      title="WhatsApp"
    >
      <Answered answer={answer} name="WhatsApp">
        {() => <Rows empty={L("ui.agentPage.noNumbers")} rows={rows} />}
      </Answered>
    </Card>
  );
};

// The folders its reading starts from: the ones under them come along.
const foldersOf = (agent: Agent, agents: Agent[], tree: DocsTree): Row[] => {
  const reads = (id: string): boolean =>
    agentMay(agent, agents, tree.folders, id, "read");
  return tree.folders
    .filter((f) => reads(f.id) && !(f.parentId !== null && reads(f.parentId)))
    .map((f) => ({
      id: f.id,
      name: f.name,
      onOpen: () => {
        navigate({ folder: f.id, kind: "documents" });
      },
    }));
};

const ReadsWiki = ({
  agent,
  edits,
}: {
  agent: Agent;
  edits: AgentEdits;
}): ReactNode => {
  const reads = (edits.wiki ?? fieldsOf(agent).wiki) === "read";
  return agent.archived ? (
    <p className="small">
      {L(reads ? "ui.agentPage.readsWiki" : "ui.agentPage.noWiki")}
    </p>
  ) : (
    <div className="agent-page__reads">
      <span className="grow">{L("ui.postgresAgents.readWiki")}</span>
      <Toggle
        label={L("ui.postgresAgents.readWiki")}
        on={reads}
        onChange={(on) => {
          editAgent(agent, { wiki: on ? "read" : "none" });
        }}
      />
    </div>
  );
};

// Why the agent can't be let search now.
const searchTrouble = (
  web: boolean,
  settings: WebSearchSettings | undefined
): string | undefined => {
  if (!web) {
    const option = L("ui.agentPage.readWeb");
    return L("ui.agentPage.searchNeedsWeb", { option });
  }
  const place = L("ui.peopleRoles.title");
  if (settings === undefined) {
    return L("ui.workspaceManager.loading");
  }
  if (settings.key === null) {
    return L("ui.agentPage.searchNeedsKey", { place });
  }
  return settings.key.state === "ready"
    ? undefined
    : L("ui.agentPage.searchKeyStopped", { place });
};

// The search goes with the pages, and takes the installation's key
// (WebSearchKey.tsx). Locked, it can still be turned off.
const SearchOfAgent = ({
  agent,
  edits,
  web,
}: {
  agent: Agent;
  edits: AgentEdits;
  web: boolean;
}): ReactNode => {
  const why = useId();
  const { failed, onRetry, value } = useAnswer(
    readSearch,
    useStore((s) => s.connectionsRev)
  );
  const on = web
    ? (edits.webSearch ?? fieldsOf(agent).webSearch)
    : edits.webSearch === true;
  const trouble = searchTrouble(web, value);
  return (
    <>
      <div className="agent-page__reads">
        <span className="grow">{L("ui.agentPage.searchWeb")}</span>
        <Toggle
          describedBy={why}
          disabled={trouble !== undefined && !on}
          label={L("ui.agentPage.searchWeb")}
          on={on}
          onChange={(webSearch) => {
            editAgent(agent, { webSearch });
          }}
        />
      </div>
      <Place name={L("ui.agentPage.searchWeb")}>
        {/* Apart from the place: its name would be read as what the switch does. */}
        <div className="agent-page__reads-why small" id={why}>
          {web && failed ? (
            <NoAnswerCame onRetry={onRetry} />
          ) : (
            trouble !== undefined && <p>{trouble}</p>
          )}
          <p className="muted">
            {L("ui.agentPage.searchLead", {
              option: L("ui.postgresAgents.searchWeb"),
              service: SEARCH_SERVICE,
            })}
          </p>
        </div>
      </Place>
    </>
  );
};

// What leaves the server is decided by the owner and administrators, here as with
// the connectors.
const WebOfAgent = ({
  agent,
  edits,
}: {
  agent: Agent;
  edits: AgentEdits;
}): ReactNode => {
  const { web: saved, webSearch: searches } = fieldsOf(agent);
  const on = edits.web ?? saved;
  return (
    <Card lead={L("ui.agentPage.webLead")} title={L("ui.agentPage.web")}>
      {agent.archived ? (
        <p className="small">
          {L(on ? "ui.agentPage.readsWeb" : "ui.agentPage.noWeb")}{" "}
          {serves("webSearch") &&
            L(searches ? "ui.agentPage.searchesWeb" : "ui.agentPage.noSearch")}
        </p>
      ) : (
        <>
          <div className="agent-page__reads">
            <span className="grow">{L("ui.agentPage.readWeb")}</span>
            <Toggle
              label={L("ui.agentPage.readWeb")}
              on={on}
              onChange={(web) => {
                // The server takes the search away with it, and refuses one
                // still to save.
                const drops = !web && edits.webSearch === true;
                editAgent(agent, { web, ...(drops && { webSearch: false }) });
              }}
            />
          </div>
          {serves("webSearch") && (
            <SearchOfAgent agent={agent} edits={edits} web={on} />
          )}
        </>
      )}
    </Card>
  );
};

const DocumentsOfAgent = ({
  agent,
  edits,
}: {
  agent: Agent;
  edits: AgentEdits;
}): ReactNode => {
  const agents = useStore((s) => s.agents);
  const { error, retry, tree } = useDocs();
  return (
    <Card
      action={
        <Settle
          onClick={() => {
            navigate({ kind: "documents" });
          }}
          to={L("ui.hubs.documents")}
        />
      }
      lead={L("ui.agentPage.documentsLead")}
      title={L("ui.hubs.documents")}
    >
      {serves("wiki") && <ReadsWiki agent={agent} edits={edits} />}
      <Answered
        answer={{
          failed: error !== null,
          onRetry: retry,
          ...(tree === null ? {} : { value: tree }),
        }}
        name={L("ui.hubs.documents")}
      >
        {(found) => (
          <Rows
            empty={L("ui.agentPage.noFolders")}
            rows={foldersOf(agent, agents, found)}
          />
        )}
      </Answered>
    </Card>
  );
};

interface Picked {
  agent: Agent;
  edits: AgentEdits;
  rows: AgentPickRows;
}

const SkillsOfAgent = ({ agent, edits, rows }: Picked): ReactNode => (
  <Card
    action={
      <Settle
        onClick={() => {
          navigate({ kind: "skills" });
        }}
        to="Skills"
      />
    }
    title="Skills"
  >
    <PickList
      agent={agent}
      edits={edits}
      empty={L("ui.agentPage.noSkills")}
      hint={L("ui.skills.teamSharing")}
      more={L("ui.agentPage.otherSkills")}
      onOpen={(id) => {
        navigate({ id, kind: "skills" });
      }}
      rows={rows.skills}
    />
  </Card>
);

const ChannelsOfAgent = ({ agent, edits, rows }: Picked): ReactNode => (
  <Card title={L("ui.agentCard.channels")}>
    <PickList
      agent={agent}
      edits={edits}
      empty={L("ui.agentPage.noChannels")}
      hint={L("ui.dialogs.whoeverIsInTheChannelReads")}
      more={L("ui.agentPage.otherChannels")}
      onOpen={(id) => {
        navigate({ id, kind: "conversation" });
      }}
      rows={rows.channels}
    />
  </Card>
);

const RoutinesOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const routines = useStore((s) => s.routines);
  const onOpen = (): void => {
    navigate({ agent: agent.id, kind: "routines" });
  };
  const rows = routines
    .filter((r) => r.agentId === agent.id && r.trigger === undefined)
    .map((r) => ({
      id: r.id,
      name: r.name,
      note: r.enabled ? routineWords(r) : L("ui.agentPage.off"),
      onOpen,
    }));
  return (
    <Card
      action={<Settle onClick={onOpen} to={L("ui.hubs.routines")} />}
      title={L("ui.hubs.routines")}
    >
      <Rows empty={L("ui.agentPage.noRoutines")} rows={rows} />
    </Card>
  );
};

const MemoriesOfAgent = ({ agent }: { agent: Agent }): ReactNode =>
  serves("agentMemories") && (
    <Card lead={L("ui.agentMemories.agentLead")} title={L("ui.memory.memory")}>
      <AgentMemories agentId={agent.id} />
    </Card>
  );

type Tab = "canais" | "ferramentas" | "perfil" | "pessoas";

// Whoever runs the installation, owner or admin, sees more than who only
// manages agents. The ids are the ones of Tucano's page (Pages.tsx).
const tabsOf = (runs: boolean): (readonly [Tab, string])[] => [
  ["perfil", L("ui.pages.profile")],
  ["canais", L("ui.pages.channelsAndSkills")],
  ["ferramentas", L("ui.agentPage.toolsAndDocuments")],
  ...(runs && serves("peopleAndRoles")
    ? [["pessoas", L("ui.peopleRoles.people")] as const]
    : []),
];

const OnlySeen = ({ runs }: { runs: boolean }): ReactNode => (
  <p className="muted small">
    {L(runs ? "ui.agentPage.onlySeen" : "ui.agentPage.onlySeenMember")}
  </p>
);

const Pane = ({
  agent,
  edits,
  rows,
  runs,
  tab,
}: Picked & {
  runs: boolean;
  tab: string;
}): ReactNode => {
  const people = useStore((s) => s.people);
  if (tab === "pessoas") {
    return <WhoCalls agent={agent} people={people} />;
  }
  if (tab === "canais") {
    return (
      <>
        <OnlySeen runs={runs} />
        <ChannelsOfAgent agent={agent} edits={edits} rows={rows} />
        {serves("listSkills", "saveSkill") && (
          <SkillsOfAgent agent={agent} edits={edits} rows={rows} />
        )}
        {serves("listRoutines") && <RoutinesOfAgent agent={agent} />}
        <MemoriesOfAgent agent={agent} />
      </>
    );
  }
  if (tab === "ferramentas") {
    return (
      <>
        {!runs && <OnlySeen runs={runs} />}
        {runs && serves("connections") && <ServicesOfAgent agent={agent} />}
        {runs && serves("whatsappState") && <NumbersOfAgent agent={agent} />}
        {runs && <WebOfAgent agent={agent} edits={edits} />}
        {serves("docs") && <DocumentsOfAgent agent={agent} edits={edits} />}
      </>
    );
  }
  return <AgentProfile agent={agent} edits={edits} />;
};

const Opened = ({ agent }: { agent: Agent }): ReactNode => {
  const role = useStore((s) => youPerson(s)?.role);
  const unsaved = useAgentEdits(agent.id);
  const rows = usePickRows(agent);
  const all = [...rows.channels, ...rows.skills];
  // An archived agent is shown as it is, and what was not saved waits for it.
  const edits = agent.archived ? {} : editsStanding(agent.id, unsaved, all);
  const runs = role === "owner" || role === "admin";
  const tabs = tabsOf(runs);
  const tab = useTab("agent", tabs);
  // Changes nothing, and so renders nothing again, unless a pick was settled.
  useEffect(() => {
    dropSettled(agent.id, all);
  });
  return (
    <Page head={<AgentHead agent={agent} edits={edits} />}>
      <Tabs page="agent" tabs={tabs} />
      {agent.archived && <ArchivedNote agent={agent} />}
      <OneVoice>
        <div className="agent-page">
          <Pane agent={agent} edits={edits} rows={rows} runs={runs} tab={tab} />
        </div>
      </OneVoice>
      {/* Outside the tab's box, or it stays under an open look panel. */}
      {!agent.archived && <SaveEdits agent={agent} edits={edits} rows={all} />}
    </Page>
  );
};

export const PostgresAgentPage = ({ id }: { id: string }): ReactNode => {
  const access = useAgentAccess();
  const agent = useStore((s) => agentById(s, id));
  return access?.manage !== true ||
    !serves("updateAgent") ||
    agent === undefined ||
    agent.deleted === true ? (
    <Page title={L("ui.agentPage.gone")}>
      <p className="muted">{L("ui.agentPage.goneWhy")}</p>
    </Page>
  ) : (
    <Opened agent={agent} />
  );
};
