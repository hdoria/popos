// The narrow column of icons at the window's left edge: the servers, when there
// is more than one (RailServers.tsx), search, the activity bell, the pages
// (Aprovações, Quadro, Conhecimento, Operação, Loja) and, at its foot, the
// settings and the person's own face. The conversations are the column beside it
// (Sidebar.tsx), which can be hidden while the rail stays.
import { useCallback, useState } from "react";
import type { MouseEvent, ReactNode } from "react";

import { L } from "../../../shared/lang";
import { moveBefore, nudge, ordered } from "../../../shared/list-order";
import { sortClass, useHoldReorder } from "../reorder";
import type { HoldReorder } from "../reorder";
import { serves } from "../served";
import {
  docsWaitingCount,
  inboxCount,
  initials,
  noticesToRead,
  navigate,
  openDialog,
  pendingApprovals,
  peoplePageServed,
  setTab,
  shortcut,
  teamMode,
  updateSettings,
  useStore,
  youPerson,
} from "../store";
import { useDesktopLayout } from "./DesktopBar";
import { ContextMenu } from "./Dialogs";
import type { MenuItem, MenuState } from "./Dialogs";
import { Glyph, hubOf, hubTab, openHub, useHubTabs } from "./Hubs";
import type { HubId } from "./Hubs";
import { useSidebarParts } from "./Missions";
import { NoticesButton } from "./Notices";
import { RailButton } from "./RailButton";
import { RailServers } from "./RailServers";
import {
  setHidden,
  topLabel,
  useAvailable,
  useHidden,
  useWaitingIn,
} from "./sidebar-top";
import type { TopItem } from "./sidebar-top";
import { markStoreSeen, storeSeen } from "./store/seen";
import { Icon, MeAvatar } from "./ui";

// The Tuca heads the agents' list instead.
type RailItem = Exclude<TopItem, "tuca">;

interface Page {
  active: boolean;
  badge: number;
  fresh: boolean;
  glyph: ReactNode;
  hub?: HubId;
  handleOpen: () => void;
}

const GLYPH = 18;

function useHubPage(hub: HubId): Page {
  const tabs = useHubTabs(hub);
  const active = useStore((s) => hubOf(hubTab(s.view)) === hub);
  return {
    active,
    badge: tabs.reduce((n, t) => n + t.badge, 0),
    fresh: !active && tabs.some((t) => t.fresh),
    glyph: <Glyph name={hub} size={GLYPH} />,
    hub,
    handleOpen: () => {
      openHub(hub, tabs);
    },
  };
}

function usePages(): Record<RailItem, Page> {
  const kind = useStore((s) => s.view?.kind);
  const parts = useSidebarParts();
  const approvals = useStore((s) =>
    teamMode(s)
      ? inboxCount(s)
      : pendingApprovals(s).length + docsWaitingCount(s)
  );
  const toRead = useStore((s) => noticesToRead(s).length > 0);
  const newBoard = parts.fresh("board");
  const newStore = kind !== "store" && !storeSeen();
  return {
    approvals: {
      active: kind === "approvals",
      badge: approvals,
      fresh: toRead && kind !== "approvals",
      glyph: <Icon name="shield" size={GLYPH} />,
      handleOpen: () => {
        navigate({ kind: "approvals" });
      },
    },
    board: {
      active: kind === "board",
      badge: 0,
      fresh: newBoard,
      glyph: <Icon name="board" size={GLYPH} />,
      handleOpen: () => {
        if (newBoard) {
          parts.seen("board");
        }
        navigate({ kind: "board" });
      },
    },
    knowledge: useHubPage("knowledge"),
    operations: useHubPage("operations"),
    store: {
      active: kind === "store",
      badge: 0,
      fresh: newStore,
      glyph: <Icon name="store" size={GLYPH} />,
      handleOpen: () => {
        if (newStore) {
          markStoreSeen();
        }
        navigate({ kind: "store" });
      },
    },
  };
}

interface RailRowProps {
  /** Taken out by the person, here again while something waits in it. */
  back: boolean;
  item: RailItem;
  onMenu: (e: MouseEvent, items: MenuItem[]) => void;
  page: Page;
  sort: HoldReorder;
}

const RailRow = ({
  back,
  item,
  onMenu,
  page,
  sort,
}: RailRowProps): ReactNode => {
  const label = useStore((s) => topLabel(item, teamMode(s)));
  const button = (
    <RailButton
      active={page.active}
      badge={page.badge}
      fresh={page.fresh}
      hint={back ? L("ui.sidebar.youRemovedThisFromTheSidebar") : undefined}
      hub={page.hub}
      label={label}
      onClick={page.handleOpen}
    >
      {page.glyph}
    </RailButton>
  );
  if (!serves("updateSettings")) {
    return <div className="rail__row">{button}</div>;
  }
  return (
    <div
      className={`rail__row ${back ? "is-back" : ""}${sortClass(sort, item)}`}
      {...sort.rowProps(item)}
      onContextMenu={(e) => {
        onMenu(e, [
          {
            icon: "expand",
            label: L("ui.sidebar.open"),
            onClick: page.handleOpen,
          },
          {
            icon: "hide",
            label: L("ui.sidebar.takeOutOfTheSidebar"),
            onClick: () => {
              setHidden(item, true);
            },
          },
        ]);
      }}
    >
      {button}
    </div>
  );
};

// What the person took out: a click lists it, and picking one puts it back.
const TuckedButton = ({
  items,
  menuOpen,
  onMenu,
}: {
  items: TopItem[];
  menuOpen: boolean;
  onMenu: (menu: MenuState) => void;
}): ReactNode => {
  const team = useStore(teamMode);
  const label =
    items.length === 1
      ? L("ui.sidebar.n1Hidden")
      : L("ui.sidebar.itemscountHidden", { itemsCount: items.length });
  const handleOpen = (e: MouseEvent<HTMLButtonElement>): void => {
    const at = e.currentTarget.getBoundingClientRect();
    onMenu({
      head: { lines: [L("ui.sidebar.putItBackInTheSidebar")], title: label },
      items: items.map((item) => ({
        icon: "eye",
        label: topLabel(item, team),
        onClick: () => {
          setHidden(item, false);
        },
      })),
      x: at.right + 6,
      y: at.top,
    });
  };
  return (
    <RailButton label={label} menuOpen={menuOpen} onClick={handleOpen}>
      <Icon name="more" size={GLYPH} />
    </RailButton>
  );
};

// The settings; on PostgreSQL, where they aren't all served, the people and
// their roles.
const SettingsButton = (): ReactNode => {
  const platform = useStore((s) => s.platform);
  const kind = useStore((s) => s.view?.kind);
  if (serves("updateSettings")) {
    return (
      <RailButton
        active={kind === "settings"}
        className="rail__gear"
        keys={shortcut(platform, ",")}
        label={L("ui.workspaces.settings")}
        onClick={() => {
          navigate({ kind: "settings" });
        }}
      >
        <Icon name="gear" size={GLYPH} />
      </RailButton>
    );
  }
  if (!peoplePageServed()) {
    return null;
  }
  return (
    <RailButton
      active={kind === "people"}
      className="rail__gear"
      label={L("ui.peopleRoles.title")}
      onClick={() => {
        navigate({ kind: "people" });
      }}
    >
      <Icon name="gear" size={GLYPH} />
    </RailButton>
  );
};

// Whose window this is. Alone on a computer there is no one to tell apart. My
// name and picture are in Settings, or on the people's page where the settings
// aren't served.
const MeButton = (): ReactNode => {
  const me = useStore(youPerson);
  const team = useStore(teamMode);
  const settings = serves("updateSettings");
  if (!me || !team || !(settings || peoplePageServed())) {
    return null;
  }
  return (
    <RailButton
      className="rail__me"
      hint={L("ui.rail.yourProfile")}
      label={me.name}
      onClick={() => {
        if (settings) {
          setTab("settings", "pessoas");
          navigate({ kind: "settings" });
        } else {
          navigate({ kind: "people" });
        }
      }}
    >
      <MeAvatar initials={initials(me.name)} picture={me.picture} size={28} />
    </RailButton>
  );
};

export const Rail = (): ReactNode => {
  const desktop = useDesktopLayout();
  const platform = useStore((s) => s.platform);
  const navOrder = useStore((s) => s.settings.navOrder);
  const pages = usePages();
  const available = useAvailable();
  const hidden = useHidden();
  const waiting = useWaitingIn();
  const [menu, setMenu] = useState<MenuState>(null);
  const closeMenu = useCallback(() => {
    setMenu(null);
  }, []);

  const isBack = (i: TopItem): boolean =>
    hidden.includes(i) && (waiting[i] ?? 0) > 0;
  const tucked = available.filter((i) => hidden.includes(i) && !isBack(i));
  // One taken out keeps its place in the order for when it comes back.
  const items = ordered(
    available.filter((i) => i !== "tuca").map((id) => ({ id })),
    navOrder
  );
  const shown = items.map((i) => i.id).filter((i) => !tucked.includes(i));
  const sort = useHoldReorder({
    group: "nav",
    onDrop: (id, before) => {
      updateSettings({
        navOrder: moveBefore(
          items,
          navOrder,
          id,
          before === "end:nav" ? undefined : before
        ),
      });
    },
    onNudge: (id, by) => {
      updateSettings({
        navOrder: nudge(items, navOrder, id, by, (i) =>
          shown.some((s) => s === i)
        ),
      });
    },
  });
  const openMenu = (e: MouseEvent, list: MenuItem[]): void => {
    e.preventDefault();
    setMenu({ items: list, x: e.clientX, y: e.clientY });
  };
  const atEnd = sort.carrying() && sort.over === "end:nav";

  return (
    <nav
      aria-label={L("ui.rail.pages")}
      className={`rail ${menu ? "is-menu-open" : ""}`}
    >
      <RailServers />
      {desktop && (
        <>
          <RailButton
            keys={shortcut(platform, "K")}
            label={L("ui.dialogs.goTo")}
            onClick={() => {
              openDialog({ kind: "search" });
            }}
          >
            <Icon name="search" size={GLYPH} />
          </RailButton>
          <NoticesButton />
          <hr className="rail__sep" />
        </>
      )}
      {shown.map((item) => (
        <RailRow
          back={isBack(item)}
          item={item}
          key={item}
          onMenu={openMenu}
          page={pages[item]}
          sort={sort}
        />
      ))}
      <div
        className={`rail__end ${atEnd ? "is-over" : ""}`}
        {...sort.zoneProps("end:nav")}
      >
        {tucked.length > 0 && (
          <TuckedButton
            items={tucked}
            menuOpen={menu?.head !== undefined}
            onMenu={setMenu}
          />
        )}
      </div>
      {/* Here so that Tab goes from the button to its menu. */}
      <ContextMenu menu={menu} onClose={closeMenu} />
      {/* The list is hidden: the way back to it, where no page moves. */}
      {desktop?.collapsed === true && !desktop.focus && (
        <RailButton
          className="rail__expand"
          keys={shortcut(platform, "Shift+B")}
          label={
            desktop.peek ? L("ui.desktop.collapse") : L("ui.desktop.expand")
          }
          onClick={() => {
            desktop.toggle();
          }}
        >
          <Icon name="panel" size={GLYPH} />
        </RailButton>
      )}
      <SettingsButton />
      <MeButton />
    </nav>
  );
};
