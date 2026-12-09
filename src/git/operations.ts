export const GIT_OPERATIONS = [
  "clone",
  "fetch",
  "pull",
  "checkout",
  "merge",
  "delete_branch",
] as const;

export type GitOperation = (typeof GIT_OPERATIONS)[number];
