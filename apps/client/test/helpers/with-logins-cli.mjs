// The manager's `with-logins` command from source, for the browser fixture's test agent.
import { runWithLogins } from '../../../agent-manager/src/lib/with-logins.ts';

process.exitCode = await runWithLogins(process.argv.slice(2));
