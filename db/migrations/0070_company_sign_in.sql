-- Signing in with the company's account (docs/adr/0014).

-- The one OpenID Connect provider people may sign in with: its issuer, the id this server has there and the secret that
-- goes with it, sealed under the server's own key and bound to both. No secret: the provider takes this server without one.
CREATE TABLE company_sign_in (
  singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
  issuer text NOT NULL CHECK (length(issuer) BETWEEN 1 AND 500),
  client_id text NOT NULL CHECK (length(client_id) BETWEEN 1 AND 500),
  sealed text,
  connected_at bigint NOT NULL
);

-- Whose account there is whose here: only one its person linked, already signed in. It is known by the subject the
-- provider gives it, never by an email, which is only how the provider last showed it to its person.
CREATE TABLE company_accounts (
  person_id text PRIMARY KEY REFERENCES people (id),
  issuer text NOT NULL,
  subject text NOT NULL CHECK (length(subject) BETWEEN 1 AND 255),
  account text,
  linked_at bigint NOT NULL,
  UNIQUE (issuer, subject)
);
