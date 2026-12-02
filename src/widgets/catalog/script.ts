import {
  checkCommandDescriptor,
  renderCommandWidget,
  SHARED_COMMAND_OPTIONS,
} from "../commandRunner";
import { defineWidget } from "../define";

/** `command`'s sibling: the same runner, handed shell source rather than an executable. */
export default defineWidget({
  type: "script",
  render: renderCommandWidget,
  options: {
    script: { kind: "string", doc: "Shell source to run, so pipes, `$VAR`, and `$(...)` work." },
    args: {
      kind: "string-array",
      doc: "Arguments appended to the end of the script source, each single-quoted, so they become arguments of its last command.",
    },
    ...SHARED_COMMAND_OPTIONS,
  },
  check: checkCommandDescriptor,
});
