// What a stand-in for a provider at its own names is seen with
// (provider-itself.ts): an authority of the test's own and a certificate for
// `names`, which nothing outside the container is ever given.
import { execFileSync } from "node:child_process";
import { chmodSync, writeFileSync } from "node:fs";
import path from "node:path";

const settings = (names: readonly string[]): string => `[req]
distinguished_name = dn
prompt = no
[dn]
CN = popos test
[ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
[leaf]
basicConstraints = critical, CA:FALSE
extendedKeyUsage = serverAuth
subjectAltName = ${names.map((n) => `DNS:${n}`).join(", ")}
`;

export function certificates(dir: string, names: readonly string[]): void {
  const ssl = (args: string): void => {
    execFileSync("openssl", args.split(" "), { cwd: dir, stdio: "pipe" });
  };
  writeFileSync(path.join(dir, "x.cnf"), settings(names));
  // Another name than the leaf's, which would be read as signed by itself.
  ssl(
    "req -x509 -newkey rsa:2048 -nodes -days 2 -config x.cnf -extensions ca -subj /CN=popos-authority -keyout ca.key -out ca.pem"
  );
  ssl(
    "req -new -newkey rsa:2048 -nodes -config x.cnf -keyout leaf.key -out leaf.csr"
  );
  ssl(
    "x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 2 -extfile x.cnf -extensions leaf -out leaf.pem"
  );
  writeFileSync(path.join(dir, "resolv.conf"), "nameserver 127.0.0.1\n");
  for (const file of ["ca.pem", "leaf.key", "leaf.pem", "resolv.conf"]) {
    chmodSync(path.join(dir, file), 0o644);
  }
}
