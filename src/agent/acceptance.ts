import type { Message } from "../providers/types";
import { stripSystemReminders } from "../skills/compose";
import { isCodingTask } from "./coding-task";
import { PLAN_APPROVAL_MESSAGE, looksLikeApproval } from "./plan-mode";

/** Host-generated workflow instructions are not new product requirements. */
export function isWorkflowPrompt(text: string): boolean {
  return /^(?:Implement step \d+ of \d+|Review the already-approved specification|Read the approved spec|Apply this one bounded revision pass|The plan is approved|Implement the approved spec)/i.test(
    text.trim(),
  );
}

/** Preserve the user's wording independently of model-authored specs. Kept outside the lossy
 * digest. A new /spec starts a new contract; recent corrections remain authoritative. */
function authoredRequests(messages: Message[]): string[] {
  return messages
    .filter((m) => m.role === "user")
    .filter((m) => m.userRequest !== null)
    .map((m) => ({
      text: stripSystemReminders(m.userRequest ?? m.content).trim(),
      authored: m.userRequest !== undefined,
    }))
    .filter(({ text, authored }) => text && (authored || !isWorkflowPrompt(text)))
    .map(({ text }) => text);
}

/** Explicit requests to create a branch for work. An absent name leaves naming to the model. */
export function newBranchRequest(input: string): { name?: string } | null {
  if (/^\s*(?:how|what|why|should|can i)\b/i.test(input)) return null;
  const branch = input.match(
    /(?:^|[.!?]\s+|\n)\s*(?:please\s+)?(?:create|(?:make|implement|do|put|apply)\b[^.!?\n]{0,100}?\b(?:in|on))\s+(?:(?:a|another)\s+(?:(?:new|separate|feature|dedicated)\s+)?|its own\s+)(?:git\s+)?branch\b(?:\s+(?:named|called)\s+`?([\w./-]+)`?|\s+`([^`]+)`)?/i,
  );
  if (!branch) return null;
  return { name: (branch[1] ?? branch[2])?.replace(/\.$/, "") };
}

/** Recover the feature being approved from durable user messages, including qualifiers such
 * as "Go for it. Make the changes in a branch." */
export function approvedImplementationRequest(input: string, history: Message[]): string | null {
  const approval = input.trim().split(/(?<=[.!?])\s+/, 2)[0] ?? "";
  if (
    !looksLikeApproval(input) &&
    input.trim() !== PLAN_APPROVAL_MESSAGE &&
    !(looksLikeApproval(approval) && newBranchRequest(input)) &&
    !/^(?:go ahead|proceed) with (?:the|those) (?:fixes|changes|redesign|implementation)[.!]?$/i.test(
      input.trim(),
    )
  ) {
    return null;
  }
  const prior = authoredRequests(history).at(-1);
  return prior && isCodingTask(prior) ? prior : null;
}

export function originalUserRequests(messages: Message[]): string {
  const requests = authoredRequests(messages);
  let specStart = -1;
  requests.forEach((text, i) => {
    if (/^\/spec\b/i.test(text)) specStart = i;
  });
  const relevant = specStart >= 0 ? requests.slice(specStart) : requests.slice(-1);
  const text = relevant.join("\n\n");
  return text.length <= 8000
    ? text
    : `${relevant[0]!.slice(0, 1000)}\n[older dialogue omitted]\n${text.slice(-6900)}`;
}

export function acceptanceReminder(requests: string): string {
  return requests
    ? `<system-reminder>Original user requirements and corrections (verbatim; later corrections take precedence). Check the spec, implementation, and tests against these words. A generated spec must not reverse them. External API assumptions require documentation or an observed response fixture before writing mocks.\n\n${requests}</system-reminder>`
    : "";
}
