// The desktop app's own technical identity (config/identity.json, docs/adr/0003): what the system tells it apart by.
// `name` is the app's folder, its data folder and its keychain service; `scheme`, the links the system hands it.
// Changing any of them makes another app: an installed one loses its servers. The name people read is the product's
// (src/shared/product.ts) and may change.
import identity from "../../config/identity.json" with { type: "json" };

export const IDENTITY = Object.freeze(identity);

// Links from before this app had a scheme of its own, and the phone apps', which only know this one (mobile/).
export const TUCANO_SCHEME = "tucano";
