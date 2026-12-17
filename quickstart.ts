/**
 * The `omega init` quickstart entry, kept for tooling that looks for it. The app now lives in src/:
 * this runs the same command as `npm start` (plan a repository; see README.md).
 *
 *   node quickstart.ts --repo ../my-backend
 */
import { main } from "./src/cli.ts";

process.exitCode = await main(["plan", ...process.argv.slice(2)]);
