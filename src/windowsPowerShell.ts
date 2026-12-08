import { execFile } from "node:child_process";
import path from "node:path";

/**
 * Run a Windows PowerShell script and return its UTF-8 output.
 * Values go in environment variables, so paths with Chinese, spaces, "!" or "'" need no quoting.
 */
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
