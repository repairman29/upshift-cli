/**
 * NO_COLOR support (https://no-color.org).
 *
 * chalk 5 decides its colour level from the TTY and FORCE_COLOR only; it does not read NO_COLOR.
 * So `NO_COLOR=1 upshift scan` on a terminal still emitted ANSI escapes. Importing this module
 * applies the convention once to the shared chalk instances (both stdout and stderr): a non-empty
 * NO_COLOR turns colour off, unless the user explicitly asked for colour with FORCE_COLOR.
 */
import chalk, { chalkStderr, type ColorSupportLevel } from "chalk";

/** The colour level to use given the environment and the level chalk auto-detected. */
export function colorLevelFor(env: NodeJS.ProcessEnv, detected: ColorSupportLevel): ColorSupportLevel {
  const forced = env.FORCE_COLOR;
  if (forced !== undefined && forced !== "" && forced !== "0" && forced !== "false") return detected;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return 0;
  return detected;
}

/** Apply NO_COLOR to chalk's shared instances. Idempotent. */
export function applyColorEnv(env: NodeJS.ProcessEnv = process.env): void {
  chalk.level = colorLevelFor(env, chalk.level);
  chalkStderr.level = colorLevelFor(env, chalkStderr.level);
}

applyColorEnv();
