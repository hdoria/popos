// The servers this app is connected to, at the top of the rail (Rail.tsx) once
// there is more than one: each by its picture, and the way to add another.
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";
import { railServers, useDesktopPlaces } from "./desktop-places";
import { RailButton } from "./RailButton";
import { Icon } from "./ui";
import { WorkspaceMark } from "./Workspaces";

export const RailServers = (): ReactNode => {
  const servers = railServers(useDesktopPlaces());
  if (servers.length === 0) {
    return null;
  }
  return (
    <>
      <div
        aria-label={L("ui.workspaces.servers")}
        className="rail__servers"
        role="group"
      >
        {servers.map(({ face, id, name, open }) => (
          <RailButton
            active={open}
            className="rail__server"
            current="true"
            hint={face && name}
            key={id}
            label={face?.name ?? name}
            onClick={() => {
              if (!open) {
                window.tucano.places?.go({ id, kind: "server" });
              }
            }}
          >
            <WorkspaceMark
              className="rail__logo"
              decorative
              key={face?.picture}
              name={face?.name ?? name}
              picture={face?.picture}
            />
          </RailButton>
        ))}
        <RailButton
          label={L("ui.servers.connectToAServer")}
          onClick={() => {
            window.tucano.places?.go({ kind: "connect" });
          }}
        >
          <Icon name="plus" size={18} />
        </RailButton>
      </div>
      <hr className="rail__sep" />
    </>
  );
};
