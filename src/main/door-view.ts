// What the app's first screen says at each step (door.ts), for the page to draw
// (connect-page.ts).
import { L } from "../shared/lang";
import { PRODUCT } from "../shared/product";

export interface DoorField {
  hint?: string;
  label: string;
  name: "about" | "address" | "code" | "email" | "person";
  value?: string;
}
export interface DoorLink {
  // Seconds until it works, and what it says until then.
  after?: { seconds: number; text: string };
  do: "change" | "elsewhere" | "resend";
  label: string;
}
export interface DoorView {
  error?: string;
  fields: DoorField[];
  // What the button does, and what it says.
  go?: { do: "address" | "code" | "email" | "join"; label: string };
  // Whose door this is, always in sight once it's known.
  host?: string;
  links: DoorLink[];
  // Something to read before going on, which isn't an error of theirs.
  note?: string;
  text: string;
  title: string;
}

// What lets someone new say their name: an invite's own code, or the request
// their email proved.
export type JoinProof = { code: string } | { flow: string };

interface AddressStep {
  address: string;
  at: "address";
}
interface CodeStep {
  at: "code";
  email: string;
  flow?: string;
  resendAt: number;
}
interface EmailStep {
  at: "email";
  email: string;
}
interface JoinStep {
  at: "join";
  by?: string;
  // The invite isn't the one they were reading before.
  changed: boolean;
  joinsAs?: string;
  proof: JoinProof;
  typed: { about: string; person: string };
}
export type Step =
  | AddressStep
  | CodeStep
  | EmailStep
  | JoinStep
  | { at: "no-email" };

const elsewhere = (): DoorLink => ({
  do: "elsewhere",
  label: L("main.door.elsewhere"),
});
const change = (): DoorLink => ({
  do: "change",
  label: L("shared.signIn.changeEmail"),
});

const addressView = ({ address }: AddressStep): DoorView => ({
  fields: [
    {
      hint: L("main.door.addressHint"),
      label: L("main.door.address"),
      name: "address",
      value: address,
    },
  ],
  go: { do: "address", label: L("main.door.next") },
  links: [],
  text: L("main.door.addressText"),
  title: L("shared.signIn.title", { product: PRODUCT.displayName }),
});

const emailView = ({ email }: EmailStep, product: string): DoorView => ({
  fields: [{ label: L("shared.signIn.email"), name: "email", value: email }],
  go: { do: "email", label: L("shared.signIn.sendCode") },
  links: [elsewhere()],
  text: L("shared.signIn.emailText"),
  title: L("shared.signIn.title", { product }),
});

const noEmailView = (product: string): DoorView => ({
  fields: [],
  links: [elsewhere()],
  text: L("shared.signIn.noEmail", { product }),
  title: L("shared.signIn.title", { product }),
});

function codeView({ email, resendAt }: CodeStep): DoorView {
  const seconds = Math.ceil((resendAt - Date.now()) / 1000);
  const resend: DoorLink = {
    do: "resend",
    label: L("shared.signIn.resend"),
    ...(seconds > 0
      ? { after: { seconds, text: L("shared.signIn.resendSoon") } }
      : {}),
  };
  return {
    fields: [
      {
        hint: L("shared.signIn.codeShape"),
        label: L("shared.signIn.code"),
        name: "code",
      },
    ],
    go: { do: "code", label: L("shared.signIn.enter") },
    links: [resend, change()],
    text: L("shared.signIn.codeText", { email }),
    title: L("shared.signIn.codeTitle"),
  };
}

const invitedText = ({ by, joinsAs }: JoinStep, product: string): string => {
  const who =
    by === undefined
      ? L("shared.invite.youWereInvited", { product })
      : L("shared.invite.byInvitedYou", { by });
  return joinsAs === undefined ? who : `${who}. ${joinsAs}`;
};

const joinView = (step: JoinStep, product: string): DoorView => ({
  fields: [
    {
      label: L("shared.invite.yourName"),
      name: "person",
      value: step.typed.person,
    },
    {
      hint: L("shared.invite.aboutHintOptional"),
      label: L("shared.invite.whatYouDo"),
      name: "about",
      value: step.typed.about,
    },
  ],
  go: { do: "join", label: L("shared.invite.joinTheTeam") },
  links: ["flow" in step.proof ? change() : elsewhere()],
  ...(step.changed ? { note: L("shared.invite.changed") } : {}),
  text: invitedText(step, product),
  title: L("shared.signIn.joinTitle"),
});

// `name`: the server's own, once it said it.
export function stepView(
  step: Step,
  product: string = PRODUCT.displayName
): DoorView {
  if (step.at === "address") {
    return addressView(step);
  }
  if (step.at === "email") {
    return emailView(step, product);
  }
  if (step.at === "code") {
    return codeView(step);
  }
  return step.at === "join" ? joinView(step, product) : noEmailView(product);
}
