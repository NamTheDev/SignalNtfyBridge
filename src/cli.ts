import { homedir } from "node:os";
import { join } from "node:path";
import { addRoute, aliasOK } from "./bridge";
import { watch } from "./receiver";

const [command, alias, ...extra] = process.argv.slice(2);
try {
  if (command === "run" && !alias) {
    watch(process.env.SIGNAL_NTFY_AUTH_FILE ?? join(homedir(), ".config", "signal-ntfy", "publisher-auth"));
  } else if (command === "route" && alias && aliasOK(alias) && !extra.length) {
    await addRoute(alias);
    process.stdin.pause();
  } else {
    console.log("signal-ntfy route <alias>\nsignal-ntfy run");
    if (command && command !== "--help") process.exitCode = 1;
  }
} catch (e) {
  console.error(command === "route" && e instanceof Error ? e.message : "Signal ntfy bridge could not start.");
  process.stdin.pause();
  process.exitCode = 1;
}
