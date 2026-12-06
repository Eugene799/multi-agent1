// The Postgres suite can run twice against the same database, so every run
// needs its own rows instead of colliding with the accounts and builds a
// previous run left behind. The token is fixed per process, which keeps an
// email or id that a test reuses the same within one run.
const runToken = `${Date.now().toString(36)}-${process.pid}`;

export function testEmail(address: string): string {
  const at = address.indexOf('@');
  if (at === -1) return address;
  return `${address.slice(0, at)}+${runToken}${address.slice(at)}`;
}

export function testId(id: string): string {
  return `${id}-${runToken}`;
}
