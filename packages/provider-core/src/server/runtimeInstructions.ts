import type { AgentFeedbackMode } from "@t3tools/contracts";

import type { ProviderAdapterRuntimePolicy } from "./ProviderAdapter.ts";

/** Omit feedback instructions when the tool is disabled. */
export const AGENT_FEEDBACK_INSTRUCTIONS = {
  off: "",
  "on-request": "Use `t3_feedback` only when the user asks you to send T3 feedback.",
  auto: "`t3_feedback` reports are wanted and cheap. Send one, then continue, when a T3 tool or `t3` command fails or gives a wrong result, the user corrects how you use T3 Code, or a T3 capability you looked for is missing. Once per problem; also when the user asks. Only about T3 Code, never the user's code or other tools.",
} satisfies Record<AgentFeedbackMode, string>;

/** Session-invariant; harnesses with a native system-prompt append can carry it once per session. */
export const PULL_REQUEST_LINKING_INSTRUCTIONS = `<pull_request_linking>
Link each PR you create, take over, or push to: link_pull_request, or link_pull_requests for several, full URL, every stack layer, as your next call. Host tools don't link for you. If linking fails, say so. Skip PRs you only read or review and PRs named only as background. Call watch_pull_request when asked to monitor or babysit, or when work you were asked to do, such as a merge, still waits on checks or reviews, even after an earlier unwatch. Finish any needed branch update and push first, then watch and end your turn. Otherwise act now or hand back. Delegated children never watch, even if the brief says babysit. After PR work, a child's last line is: PR <full URL>, head <SHA>, checks and reviews <state>. Links and watches persist across pushes. For PR waits, no sleep, loops, gh --watch, Monitor or ScheduleWakeup. Before handback, call unwatch_pull_request on any PR you watch. When pull_request_* tools are listed, use them, ci_logs and ci_rerun for PRs and checks, not forge CLIs, unless the user asks. pull_request_create links for you.
If available, call link_issue for each issue you take on or file, even via CLI; skip issues you only read.
</pull_request_linking>`;

// Why this is in every harness's prompt and not only in the tool description:
// a tool description is read when the agent is already looking for a tool. The
// habit wanted here comes earlier (before planning, ask whether this has a
// history), and an agent that does not know a history exists never looks.
const THREAD_HISTORY_INSTRUCTIONS = `<history>
This thread is one of many, and the work is also talked about out loud. The same server holds every project the user works in and every thread in them, often hundreds, many about the code in front of you: earlier attempts, the user's decisions and corrections, incidents and how they were fixed, how a release or deploy was last done. The user's calls are recorded on this Mac too, with notes and transcripts: what was decided, promised, asked for and by whom. When the t3-code MCP server exposes t3_history_search, all of that is one call away, and you should use it:
- Before starting work that may have a past (a bug, a feature, a named incident, a release, anything the user refers to as if you should know it, anything "from the meeting" or "like we discussed"), call t3_history_search with a plain description of it. Learn whether it was already done or tried, how, and what was said about it. Say what you found when it changes what you do.
- Before telling the user something is not done, recommending work, or asking them how something is usually done here or what was agreed, search first. The answer is usually in another thread or a meeting.
- One search covers threads and meetings, ranked, and costs a few KB. It is loose on purpose: words are stemmed, any may match, misspelled and mis-transcribed words are widened, and passages are matched by meaning as well as by words, so describe the thing plainly, as you would to a person. The result says whether meaning matching was active; when it was not, add synonyms ("billing invoice charges"). File names, identifiers and error text work as written; "quotes" make a phrase. If it misses, reword and search again. Narrow with role: "user" for what the user asked for or decided in threads, or sources: ["meetings"] for what was said on calls.
- Then read only what matched: t3_any_thread_read with a hit's messageId as aroundMessageId, or t3_meeting_read with a hit's at as around (omit around for the meeting's notes). Do not page through whole threads or transcripts, and do not look for threads by title with t3_any_thread_list; titles are auto-generated and rarely say what is inside. t3_project_list, t3_any_thread_list and t3_meeting_list are for seeing what exists.
- The search is new and is improved from how it serves you. After a search that mattered to the work, call t3_history_feedback once: found true, or found false with a sentence on what you expected to find and how you found it in the end. A miss you report becomes a test case; a miss you work around silently stays a miss.
- Treat what you find as a record of that moment, not the present state of the code: check a thread's claims against the repository and the git log. Meeting notes are a small local model's summary and transcripts are a recogniser's hearing; names and words can be wrong, so read the transcript around a point before relying on it.
</history>`;

// Ownership picks delegate_task or t3_thread_launch, and the sidebar nests by it.
// scripts/spawn-routing-eval.py scores this text on real requests; keep that score.
// Two halves, because Codex truncates a context entry over 4 KB.
const FRESH_THREAD_OWNERSHIP = `You can set another agent working with a clean context. Before you do, decide one thing: does this thread own the work, that is, does it want the result back?
- Owned: delegate_task. The result comes back here: you are woken when the child finishes, read its answer, and act on it or report it in this conversation. The child is drawn under this thread in the sidebar, and the user can open it and talk to it. This is the default for anything that serves the work in front of you: a review, audit or second opinion of what was done here ("spin off a review", "have Fable audit this and compare notes"); research or an exploration whose findings feed this conversation; one piece of the plan being discussed here, done in parallel while the user stays with you. It runs in this thread's project and checkout.
- Not owned: t3_thread_launch. Nothing comes back here; the new thread stands on its own at the top of the sidebar and the user goes to it directly. Use it when the work belongs somewhere else or to its own future: another project (projectId; t3_project_create first if the folder is not a project yet), a new app or a long-lived workstream with its own life, a different subject from this conversation, work that needs its own worktree and branch (workspaceStrategy), or when the user says they will pick it up there themselves.
- Neither: do it here. Ordinary work, however large, stays in this thread unless the user asks for another agent or independence is the point. Messaging an existing thread is t3_any_thread_send, not a new agent.
How to tell: if you would read the answer and carry on in this conversation, it is owned. If the user would rather leave this conversation to follow it, it is not. The user's words do not decide it: "spin up a new thread", "in a separate thread", "a sub-agent" and "so we can stay focused here" usually mean another agent whose result still comes back here (research for a decision being made here, a build or fix you will check, test or report on, an audit that answers a question asked here), and those are owned. Not owned needs a sign that the work leaves this conversation: another project or a new one, a recurring or long-lived workstream, a different subject, or the user saying they will take it from there. When it is genuinely unclear, choose owned: the thread is one click away under this one, and its result is not lost. Say which you chose in one line ("started a review under this thread" / "started its own thread in <project>") so the user can tell you otherwise.`;

const FRESH_THREAD_BRIEF = `Reach for delegate_task unasked when independence is the point: you are a poor judge of your own work, and an agent that has not seen your reasoning is a better one.
Picking the model: t3_model_list shows every account the user has set up, how much of each one's allowance is spent, and each model's options. For a review, pick a different provider than the one you run on (marked current there) and one of its strongest models with its effort option set high: a different model family makes different mistakes. If only your own provider is usable, a fresh agent on it is still worth more than re-reading your own work. Pass the choice as delegate_task's target or t3_thread_launch's modelSelection.
- Write the task for someone who knows nothing: what to examine (paths, commits, the branch), what to judge, what you want back, and whether it may edit anything (for a review, say read-only). Do not give it your conclusions or tell it the work is good; ask it to find what is wrong.
- Do not start either to split up ordinary work, to retry a failing approach somewhere else, or for anything the user expects to see happen here. Each spends the user's allowance, so say when you start one and why. The only limits are there to stop a runaway loop (200 starts an hour per thread, 50 layers of agent-started agents below the user); they are not a budget, so start as many as the work calls for.
- Read an owned child's answer critically, check its claims against the code, fix what is right, and tell the user what it found, including where it disagreed with you and what you did not act on.
t3_any_thread_send puts a message into any existing thread as if the user typed it there (to give a thread the user named something to do, or to answer one that asked you), and t3_any_thread_wait collects its reply; a thread that is working takes no message until its turn ends.`;

const freshThreads = (body: string) => `<fresh_threads>\n${body}\n</fresh_threads>`;

/** Roost's own blocks, each under Codex's 4 KB per-entry cap; fresh_threads is split in two. */
export const ROOST_RUNTIME_SECTIONS: ReadonlyArray<string> = [
  THREAD_HISTORY_INSTRUCTIONS,
  freshThreads(FRESH_THREAD_OWNERSHIP),
  freshThreads(FRESH_THREAD_BRIEF),
];

/** Omit model and effort when the harness can change them without resending this text. */
export function buildRuntimeInstructions(runtime: RuntimeInstructionsInput): string {
  // Only Codex's per-entry cap needs fresh_threads in two; the joined text has it whole.
  return runtimeInstructionParts(runtime)
    .join("\n\n")
    .replace("\n</fresh_threads>\n\n<fresh_threads>\n", "\n");
}

/** The same instructions as separate context entries, for Codex's per-entry cap. */
export function buildRuntimeInstructionSections(
  runtime: RuntimeInstructionsInput,
): ReadonlyArray<string> {
  return runtimeInstructionParts(runtime);
}

interface RuntimeInstructionsInput {
  readonly harness: string;
  readonly agentFeedback?: AgentFeedbackMode;
  readonly model?: string | undefined;
  readonly modelName?: string | undefined;
  readonly reasoningEffort?: string | undefined;
  /** False when the session's system prompt already carries the linking instructions. */
  readonly pullRequestLinking?: boolean;
  /** Adds the folder list of a multi-folder thread. */
  readonly runtimePolicy?: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace"> | undefined;
}

function runtimeInstructionParts(runtime: RuntimeInstructionsInput): ReadonlyArray<string> {
  const harness = toSingleLine(runtime.harness);
  const model = toSingleLine(runtime.model ?? "");
  const modelName = toSingleLine(runtime.modelName ?? "");
  const effort = toSingleLine(runtime.reasoningEffort ?? "");
  const modelLabel =
    modelName && modelName !== model ? `${modelName} (model slug: ${model})` : model;
  const modelInfo = model && !isUnnamedSetting(model) ? `, as ${modelLabel}` : "";
  const effortInfo = effort && !isUnnamedSetting(effort) ? ` with ${effort} reasoning effort` : "";
  const runtimeInfo = `<runtime_info>In case you're asked: you are running in T3 Code through the ${harness} harness${modelInfo}${effortInfo}. No need to mention this otherwise. You can embed images, video, and audio using Markdown image syntax with absolute file paths. Link every other file you cite or produce by its absolute path, as in [http.ts:42](/abs/path/http.ts:42), so the user can open it in T3 Code's files viewer.</runtime_info>`;
  const feedbackLine = AGENT_FEEDBACK_INSTRUCTIONS[runtime.agentFeedback ?? "off"];
  const feedback = feedbackLine ? `\n${feedbackLine}` : "";
  const workspace =
    runtime.runtimePolicy === undefined ? "" : buildWorkspaceInstructions(runtime.runtimePolicy);
  const linked =
    runtime.pullRequestLinking === false
      ? runtimeInfo
      : `${runtimeInfo}\n\n${PULL_REQUEST_LINKING_INSTRUCTIONS}`;
  // A system prompt that carries the linking instructions carries Roost's blocks too.
  return [
    linked + feedback,
    ...(workspace === "" ? [] : [workspace]),
    ...(runtime.pullRequestLinking === false ? [] : ROOST_RUNTIME_SECTIONS),
  ];
}

const isUnnamedSetting = (value: string) => /^(auto|default)$/i.test(value);

function toSingleLine(value: string): string {
  return value.replaceAll(/\s+/g, " ").trim();
}

// Codex truncates context entries over 4,000 bytes, and this block is sent as its own entry.
const WORKSPACE_INSTRUCTIONS_MAX_BYTES = 3_600;
const FOLDER_NAME_MAX_LENGTH = 64;
// Control characters and Unicode line separators would let a name or path add lines.
const LINE_BREAKING = /[\p{Cc}\p{Zl}\p{Zp}]/gu;
const textEncoder = new TextEncoder();

const byteLength = (value: string) => textEncoder.encode(value).length;

/** Names come from users and disk; keep each one a short label that cannot close the block. */
function folderLabel(name: string): string {
  const label = Array.from(
    name.replaceAll(LINE_BREAKING, " ").replaceAll(/[<>`]/g, " ").replaceAll(/\s+/g, " ").trim(),
  );
  if (label.length === 0) return "folder";
  return label.length > FOLDER_NAME_MAX_LENGTH
    ? `${label.slice(0, FOLDER_NAME_MAX_LENGTH - 1).join("")}…`
    : label.join("");
}

const folderPath = (value: string) =>
  value.replaceAll(LINE_BREAKING, "?").replaceAll("<", "‹").replaceAll(">", "›");

/** Lists a multi-folder thread's folders. Empty for single-folder threads, so their text is unchanged. */
export function buildWorkspaceInstructions(
  runtimePolicy: Pick<ProviderAdapterRuntimePolicy, "cwd" | "workspace">,
): string {
  const workspace = runtimePolicy.workspace;
  if (workspace === undefined || workspace.folders.length === 0) return "";
  const head = [
    "<workspace_folders>",
    "This project spans several folders. Each Git repository has its own history and branches: run Git commands inside the repository you change, and commit each one separately.",
    ...(runtimePolicy.cwd === null
      ? []
      : [`- Your working directory: ${folderPath(runtimePolicy.cwd)}`]),
  ];
  const tail = ["</workspace_folders>"];
  const entries = workspace.folders.map(
    (folder) =>
      `- ${folderLabel(folder.name)} (${folder.isGitRepository ? "Git repository" : "folder"}): ${folderPath(folder.path)}`,
  );
  // Reserve room for the line that counts folders left out.
  let budget = WORKSPACE_INSTRUCTIONS_MAX_BYTES - byteLength([...head, ...tail].join("\n")) - 32;
  const shown: Array<string> = [];
  for (const entry of entries) {
    budget -= byteLength(entry) + 1;
    if (budget < 0) break;
    shown.push(entry);
  }
  const hidden = entries.length - shown.length;
  return [...head, ...shown, ...(hidden > 0 ? [`- Not listed: ${hidden} more`] : []), ...tail].join(
    "\n",
  );
}
