// Signing in with the company's account (docs/adr/0014), as the app's pages
// show it.
export const COMPANY_LIMITS = { clientId: 500, issuer: 500, secret: 2000 };

// The owner's view of the provider: never the secret.
export interface CompanySignIn {
  // The address the provider must be told to send people back to.
  callback: string;
  connected?: {
    at: number;
    clientId: string;
    // Whether a secret is kept: some providers take this server without one.
    hasSecret: boolean;
    issuer: string;
    // How many people linked their account and may sign in with it.
    linked: number;
  };
}

// A person's own account there.
export interface MyCompanyAccount {
  // The owner connected a provider.
  offered: boolean;
  linked?: {
    // The email or name the provider showed it by, when it gave one.
    account?: string;
    at: number;
  };
}
