import { execFile } from "node:child_process";
import path from "node:path";

/**
 * Run a Windows PowerShell script and return its UTF-8 output.
 * Values go in environment variables, so paths with Chinese, spaces, "!" or "'" need no quoting.
 */
/** PowerShell 單引號字串：引號（含彎引號）重複一次，整串用單引號包住。 */
export function powerShellLiteral(value: string): string {
  return `'${value.replace(/['\u2018\u2019\u201A\u201B]/g, (character) => character + character)}'`;
}

export function runWindowsPowerShell(script: string, values: Record<string, string> = {}): Promise<string> {
  const file = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  // A PSModulePath from PowerShell 7 stops Windows PowerShell from loading its own modules, such as Security.
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
  Object.assign(env, values);
  const command = `[Console]::OutputEncoding = New-Object Text.UTF8Encoding($false); ${script}`;
  return new Promise((resolve, reject) => {
    execFile(file, ["-NoProfile", "-NonInteractive", "-Command", command], { encoding: "utf8", env, timeout: 30_000, windowsHide: true },
      (error, stdout) => error ? reject(error) : resolve(stdout.trim()));
  });
}
