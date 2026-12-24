// An agent's page on PostgreSQL (#203), for whoever manages agents: who may
// talk to it and what it reaches, each with a way to the screen that settles
// it. It asks only what those screens already ask, so the server leaves out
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
import { useAgentAccess } from "../postgres-agents";
import { call } from "../rpc";
import { serves } from "../served";
import {
  agentById,
  initials,
  navigate,
  openDialog,
  useStore,
  youPerson,
} from "../store";
import { ReleaseAgent } from "./AgentTest";
import { ExportAgent } from "./AgentTransfer";
import { useDocs } from "./docs/useDocs";
import { Card, Page } from "./Pages";
import { PersonAvatar } from "./PersonPicture";
import { talkTo } from "./PostgresAgents";
import { routineWords } from "./routines-view";
import { AgentAvatar, Icon } from "./ui";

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

const DocumentsOfAgent = ({ agent }: { agent: Agent }): ReactNode => {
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
      {serves("wiki") && (
        <p className="small">
          {L(
            agent.wiki === "read"
              ? "ui.agentPage.readsWiki"
              : "ui.agentPage.noWiki"
          )}
        </p>
      )}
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
        (k.agents.length === 0 || k.agents.includes(agent.id))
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

const stateOf = (agent: Agent): string => {
  if (agent.archived) {
    return ` · ${L("ui.agentPage.archived")}`;
  }
  return agent.testing === true ? ` · ${L("ui.agentTest.badge")}` : "";
};

export const PostgresAgentPage = ({ id }: { id: string }): ReactNode => {
  const access = useAgentAccess();
  const agent = useStore((s) => agentById(s, id));
  const people = useStore((s) => s.people);
  const role = useStore((s) => youPerson(s)?.role);
  if (
    access?.manage !== true ||
    !serves("updateAgent") ||
    agent === undefined ||
    agent.deleted === true
  ) {
    return (
      <Page title={L("ui.agentPage.gone")}>
        <p className="muted">{L("ui.agentPage.goneWhy")}</p>
      </Page>
    );
  }
  const runs = role === "owner" || role === "admin";
  return (
    <Page
      actions={
        <>
          <ReleaseAgent agent={agent} />
          <ExportAgent agent={agent} />
          {!agent.archived && (
            <button
              className="btn btn--sm"
              onClick={() => {
                talkTo(agent.id);
              }}
              type="button"
            >
              {L("ui.agentCard.message")}
            </button>
          )}
          <button
            className={`btn btn--sm${agent.testing === true ? "" : " btn--primary"}`}
            onClick={() => {
              openDialog({ agentId: agent.id, kind: "agent-editor" });
            }}
            type="button"
          >
            {L("ui.agentPage.edit")}
          </button>
        </>
      }
      subtitle={
        <>
          {agent.role !== "" && `${agent.role} · `}@{agent.handle}
          {stateOf(agent)}
        </>
      }
      title={
        <span className="agent-page__name">
          <AgentAvatar agent={agent} size={36} />
          {agent.name}
        </span>
      }
    >
      <div className="agent-page">
        <p className="muted small">
          {L(runs ? "ui.agentPage.onlySeen" : "ui.agentPage.onlySeenMember")}
        </p>
        {runs && serves("peopleAndRoles") && (
          <WhoCalls agent={agent} people={people} />
        )}
        {runs && serves("connections") && <ServicesOfAgent agent={agent} />}
        {runs && serves("whatsappState") && <NumbersOfAgent agent={agent} />}
        {serves("docs") && <DocumentsOfAgent agent={agent} />}
        {serves("listSkills", "saveSkill") && <SkillsOfAgent agent={agent} />}
        <ChannelsOfAgent agent={agent} />
        {serves("listRoutines") && <RoutinesOfAgent agent={agent} />}
      </div>
    </Page>
  );
};
