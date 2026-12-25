// Around a screen that loads when it opens (React's lazy). When it can't be
// drawn (a request the network lost, files a newer version replaced, a mistake
// of ours), this says so in its place, where React alone would take the whole
// page away.
import { Component, useState } from "react";
import type { ReactNode } from "react";

import { L } from "../../../shared/lang";

import "../screen-guard.css";

// The page is loaded again rather than the screen alone: React keeps the
// failure of a screen that didn't load. On a server, only once it answers:
// without network the app would give way to the browser's own error.
export const ScreenFailed = (): ReactNode => {
  const [waiting, setWaiting] = useState(false);
  return (
    <div className="screen-failed" role="alert">
      <p>{L(waiting ? "ui.screenGuard.waiting" : "ui.screenGuard.failed")}</p>
      <button
        className="btn btn--primary"
        disabled={waiting}
        onClick={() => {
          if (window.tucano.reload === undefined) {
            location.reload();
          } else {
            setWaiting(true);
            window.tucano.reload();
          }
        }}
        type="button"
      >
        {L("ui.panel.reload")}
      </button>
    </div>
  );
};

interface Props {
  children: ReactNode;
  // What shows in place of a screen that failed.
  failed: ReactNode;
  // Which screen it is: another one gets its own chance.
  screen?: unknown;
}

interface State {
  failed: boolean;
  screen: unknown;
}

export class ScreenGuard extends Component<Props, State> {
  constructor(props: Props) {
    super(props);
    this.state = { failed: false, screen: props.screen };
  }

  static getDerivedStateFromError(): Pick<State, "failed"> {
    return { failed: true };
  }

  static getDerivedStateFromProps(
    { screen }: Props,
    before: State
  ): State | null {
    return screen === before.screen ? null : { failed: false, screen };
  }

  override render(): ReactNode {
    return this.state.failed ? this.props.failed : this.props.children;
  }
}
