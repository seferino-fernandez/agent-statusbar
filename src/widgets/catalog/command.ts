import {
  checkCommandInvocation,
  renderCommandWidget,
  SHARED_COMMAND_OPTIONS,
} from "../commandRunner";
import { defineWidget } from "../define";

/**
 * Shell output on the line.
 *
 * The runner reads its own cache and spawns its own refresh (never blocking by
 * default), so this widget needs nothing collected; its reading is not one of the catalog's.
 */
export default defineWidget({
  type: "command",
  render: renderCommandWidget,
  options: {
    command: {
      kind: "string",
      doc: "The executable to run. Without `args` it is split on whitespace. Every word is single-quoted before `sh -c` runs it, so the shell expands nothing.",
    },
    args: {
      kind: "string-array",
      doc: "Arguments after the executable. Each is single-quoted before `sh -c` runs it, so the shell expands nothing.",
    },
    ...SHARED_COMMAND_OPTIONS,
  },
  check: (descriptor) => {
    const failure = checkCommandInvocation(descriptor);
    if (failure) {
      return failure;
    }
    // An empty `args` still turns off whitespace splitting, so a spaced name runs as one
    // executable. That is the one spelling for a spaced path with no arguments,
    // so this is a warning, and it cannot say the widget renders nothing.
    const name = typeof descriptor.command === "string" ? descriptor.command.trim() : "";
    return Array.isArray(descriptor.args) && descriptor.args.length === 0 && /\s/.test(name)
      ? {
          path: "args",
          message: `command '${name}' has an empty 'args', so it runs as one executable named '${name}'; remove 'args' to split it on whitespace.`,
        }
      : null;
  },
});
