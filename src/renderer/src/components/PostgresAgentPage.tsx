// An agent's page on PostgreSQL (#203, #286), for whoever manages agents: what
// it is, changed right here (AgentProfile.tsx), who may talk to it and what it
// reaches, each with a way to the screen that settles it. It asks only what those screens already ask, so the server leaves out
// here what it leaves out there: a closed channel, a folder or a routine the
// reader doesn't see. People, connected services and WhatsApp are the owner's
// and the admins'.
import { useEffect, useState } from "react";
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
import { ALL_CHATS } from "../../../shared/whatsapp";
import type { WhatsAppState } from "../../../shared/whatsapp";
import { agentChannels } from "../agent-card";
import { editAgent, fieldsOf, useAgentEdits } from "../agent-edits";
import type { AgentEdits } from "../agent-edits";
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { serves } from "../served";
import { agentById, initials, navigate, useStore, youPerson } from "../store";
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
import { Icon } from "./ui";

import "../postgres-agents.css";

const readPeople = async (): Promise<PeopleAndRoles> =>
  await call("peopleAndRoles");
const readServices = async (): Promise<ConnectionsView> =>
  await call("connections");
const readNumbers = async (): Promise<WhatsAppState> =>
  await call("whatsappState");

interface Answer<T> {
  failed: boolean;
  onRetry: () => void;
  value?: T;
}

// Read when the page opens and again each time `rev` changes. The last answer
// stays while a newer one comes.
const useAnswer = <T,>(read: () => Promise<T>, rev: unknown): Answer<T> => {
  const [value, setValue] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [tries, setTries] = useState(0);
  useEffect(() => {
    let live = true;
    const ask = async (): Promise<void> => {
      try {
        const found = await read();
        if (live) {
          setValue(found);
          setFailed(false);
        }
      } catch {
        if (live) {
          setFailed(true);
        }
      }
    };
    void ask();
    return () => {
      live = false;
    };
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- each one says the answer is old
  }, [read, rev, tries]);
  return {
    failed,
    onRetry: () => {
      setTries((n) => n + 1);
    },
    ...(value === undefined ? {} : { value }),
  };
};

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
        <button
          className="table__row table__row--btn"
          key={row.id}
          onClick={() => {
            row.onOpen();
          }}
          type="button"
        >
          <span className="grow">{row.name}</span>
          {row.note !== undefined && (
            <span className="muted small">{row.note}</span>
          )}
          <Icon name="chevron" size={12} />
        </button>
      ))}
    </div>
  );

// What a card shows until its answer comes, or when none does.
const Waiting = ({
  answer,
}: {
  answer: Pick<Answer<unknown>, "failed" | "onRetry">;
}): ReactNode =>
  answer.failed ? (
    <p className="note note--error" role="alert">
      {L("ui.agentPage.couldntLoad")}{" "}
      <button
        className="text-btn"
        onClick={() => {
          answer.onRetry();
        }}
        type="button"
      >
        {L("ui.peopleRoles.tryAgain")}
      </button>
    </p>
  ) : (
    <p className="muted small" role="status">
      {L("ui.workspaceManager.loading")}
    </p>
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
      {answer.value === undefined || answer.failed ? (
        <Waiting answer={answer} />
      ) : (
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
      {answer.value === undefined || answer.failed ? (
        <Waiting answer={answer} />
      ) : (
        <Rows empty={L("ui.agentPage.noServices")} rows={rows} />
      )}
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
      {answer.value === undefined || answer.failed ? (
        <Waiting answer={answer} />
      ) : (
        <Rows empty={L("ui.agentPage.noNumbers")} rows={rows} />
      )}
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
    <div className="agent-page__wiki">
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

const DocumentsOfAgent = ({
  agent,
  edits,
}: {
  agent: Agent;
  edits: AgentEdits;
}): ReactNode => {
  const agents = useStore((s) => s.agents);
  const docs = useDocs();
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
      {docs.tree === null || docs.error !== null ? (
        <Waiting
          answer={{ failed: docs.error !== null, onRetry: docs.retry }}
        />
      ) : (
        <Rows
          empty={L("ui.agentPage.noFolders")}
          rows={foldersOf(agent, agents, docs.tree)}
        />
      )}
    </Card>
  );
};

const SkillsOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const skills = useStore((s) => s.skills);
  const rows = skills
    .filter(
      (k) =>
        k.state === "active" &&
        (k.agents.length === 0
          ? agent.testing !== true
          : k.agents.includes(agent.id))
    )
    .map((k) => ({
      id: k.id,
      name: k.name,
      ...(k.agents.length === 0
        ? { note: L("ui.docs.docAccess.allAgents") }
        : {}),
      onOpen: () => {
        navigate({ id: k.id, kind: "skills" });
      },
    }));
  return (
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
      <Rows empty={L("ui.agentPage.noSkills")} rows={rows} />
    </Card>
  );
};

const ChannelsOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
  const conversations = useStore((s) => s.conversations);
  const rows = agentChannels(agent.id, conversations)
    .filter((c) => c.archived !== true)
    .map((c) => ({
      id: c.id,
      name: `#${c.name}`,
      onOpen: () => {
        navigate({ id: c.id, kind: "conversation" });
      },
    }));
  return (
    <Card title={L("ui.agentCard.channels")}>
      <Rows empty={L("ui.agentPage.noChannels")} rows={rows} />
    </Card>
  );
};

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
  runs,
  tab,
}: {
  agent: Agent;
  edits: AgentEdits;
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
        <ChannelsOfAgent agent={agent} />
        {serves("listSkills", "saveSkill") && <SkillsOfAgent agent={agent} />}
        {serves("listRoutines") && <RoutinesOfAgent agent={agent} />}
      </>
    );
  }
  if (tab === "ferramentas") {
    return (
      <>
        {!runs && <OnlySeen runs={runs} />}
        {runs && serves("connections") && <ServicesOfAgent agent={agent} />}
        {runs && serves("whatsappState") && <NumbersOfAgent agent={agent} />}
        {serves("docs") && <DocumentsOfAgent agent={agent} edits={edits} />}
      </>
    );
  }
  return <AgentProfile agent={agent} edits={edits} />;
};

const Opened = ({ agent }: { agent: Agent }): ReactNode => {
  const role = useStore((s) => youPerson(s)?.role);
  const unsaved = useAgentEdits(agent.id);
  // An archived agent is shown as it is, and what was not saved waits for it.
  const edits = agent.archived ? {} : unsaved;
  const runs = role === "owner" || role === "admin";
  const tabs = tabsOf(runs);
  const tab = useTab("agent", tabs);
  return (
    <Page head={<AgentHead agent={agent} edits={edits} />}>
      <Tabs page="agent" tabs={tabs} />
      {agent.archived && <ArchivedNote agent={agent} />}
      <div className="agent-page">
        <Pane agent={agent} edits={edits} runs={runs} tab={tab} />
      </div>
      {/* Outside the tab's box, or it stays under an open look panel. */}
      {!agent.archived && <SaveEdits agent={agent} edits={edits} />}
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
