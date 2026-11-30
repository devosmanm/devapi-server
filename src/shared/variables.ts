// Variables: {{name}} placeholders in requests, defined in an environment.
// One definition of what a name looks like, used by the environment rules and by the
// substitution in request preparation, so the two can never disagree.

/** Letters, digits, underscore, dot and dash; starts with a letter or underscore. (Also a CHECK in the database.) */
export const VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,99}$/;

/** A {{placeholder}}. Group 1 is what is between the braces, spaces trimmed by the caller. */
export const VARIABLE_PLACEHOLDER = /\{\{\s*([^{}]*?)\s*\}\}/g;

/** A resolved variable. Secret values must never be logged, stored in history or returned. */
export type ResolvedVariable = { value: string; secret: boolean };
export type ResolvedVariables = ReadonlyMap<string, ResolvedVariable>;
