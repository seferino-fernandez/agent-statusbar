// `agent-statusbar setup claude` rewrites this file with the absolute path of the binary it stages, so the
// staged mod runs that binary and no other. This copy is the repository's, which only the mod's own
// tests and `claude plugin validate` load: their binary is a test double, never a path.

/** The staged agent-statusbar binary this mod runs. */
export const STAGED_BINARY = "agent-statusbar";
