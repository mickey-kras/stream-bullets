/** The fixture accounts of the test environment (docs/test-environment.md), and the fixed identifiers of the seed. */
export const TEST_ACCOUNTS = [
  "viewer",
  "other_viewer",
  "owner",
  "other_owner",
  "admin",
  "pending",
  "approved",
  "rejected",
  "frozen_owner",
  "suspended_owner",
] as const;
export type TestAccount = (typeof TEST_ACCOUNTS)[number];

export function testAccountId(account: TestAccount): string {
  return `67500000-0000-4000-8000-${String(TEST_ACCOUNTS.indexOf(account) + 1).padStart(12, "0")}`;
}

export const fixtureId = (index: number): string => `67500000-0000-4000-8001-${String(index).padStart(12, "0")}`;
