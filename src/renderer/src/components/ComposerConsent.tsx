// A choice about this one message, under the field. Its name is its own words.
// What it lets go is its description: a screen reader hears it before the
// choice is made, and it shows in full once it is, where a pointer's tooltip
// doesn't reach (a phone).
import { useId } from "react";
import type { ReactNode } from "react";

interface ComposerConsentProps {
  checked: boolean;
  hint: string;
  label: string;
  name: string;
  onChange: (checked: boolean) => void;
  // Tells one hint from the other.
  what: string;
}

export function ComposerConsent({
  checked,
  hint,
  label,
  name,
  onChange,
  what,
}: ComposerConsentProps): ReactNode {
  const id = useId();
  return (
    <div className="composer__consent">
      <label className="row" title={hint}>
        <input
          aria-describedby={id}
          checked={checked}
          name={name}
          onChange={(event) => {
            onChange(event.target.checked);
          }}
          type="checkbox"
        />
        <span className="composer__hint">{label}</span>
      </label>
      <p className="composer__hint" data-hint={what} hidden={!checked} id={id}>
        {hint}
      </p>
    </div>
  );
}
