/**
 * How far work handed to a native CLI session goes by default in a project
 * (Project.completion_default, docs/tickets.md → Project).
 *
 *   commit — commit locally, do not push
 *   push   — commit and push
 *   deploy — commit, push and deploy
 *
 * The one list of accepted values: the project write path, the MCP schema and
 * whoever turns the value into prompt text all import it from here.
 */
export const PROJECT_COMPLETION_VALUES = ['commit', 'push', 'deploy'] as const;

export type ProjectCompletion = (typeof PROJECT_COMPLETION_VALUES)[number];

export const DEFAULT_PROJECT_COMPLETION: ProjectCompletion = 'commit';

export function isProjectCompletion(value: unknown): value is ProjectCompletion {
  return typeof value === 'string' && (PROJECT_COMPLETION_VALUES as readonly string[]).includes(value);
}

/**
 * Read side: a row that predates the column, or holds a value this server
 * does not know, reads as the default — the stage that goes least far.
 */
export function normalizeProjectCompletion(value: unknown): ProjectCompletion {
  return isProjectCompletion(value) ? value : DEFAULT_PROJECT_COMPLETION;
}
