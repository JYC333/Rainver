import { spawn } from "node:child_process";
import type { FileHandle } from "node:fs/promises";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";

/*
 * Runs a program that opens a PDF, in a process of its own. The PDF comes from
 * anywhere, and the code that reads it is large and partly native, so the
 * process knows no address, secret or path of the server and has limits that
 * the system enforces.
 */

/** How the process says that the PDF, and not the machine, is why there is no answer. */
const PDF_REFUSED = 3;
/** What Node needs to start, and no more of the server's environment. */
const PROCESS_ENV = ["PATH", "HOME", "LANG", "TMPDIR"];

export interface PdfInvocation {
  command: string;
  args: string[];
  env: Record<string, string>;
}

/**
 * The program `pdfProcess` beside this file, its limits and its whole environment. Processor time ends it even when the server is gone.
 * It is the compiled one, or the source itself where the server runs from it.
 */
export function pdfInvocation(
  asked: readonly [] | readonly ["pages", string], limits: { memoryBytes: number; wallMs: number }, parentEnv: NodeJS.ProcessEnv = process.env,
): PdfInvocation {
  const env: Record<string, string> = {};
  for (const name of PROCESS_ENV) if (parentEnv[name] !== undefined) env[name] = parentEnv[name]!;
  const path = fileURLToPath(new URL(`./pdfProcess${extname(import.meta.url)}`, import.meta.url));
  return { command: "prlimit", args: [`--data=${limits.memoryBytes}`, `--cpu=${Math.ceil(limits.wallMs / 1000) * 2}`, "--core=0", process.execPath, path, ...asked], env };
}

/**
 * What the program answered to the open PDF. Null when it refused the PDF, needed more than the limits or said more than
 * `answerBytes`. Throws when it could not be started, which says nothing of the PDF, and the signal's reason once `signal` ends it.
 */
export async function runPdfProgram(
  pdf: FileHandle, signal: AbortSignal, { command, args, env }: PdfInvocation, limits: { wallMs: number; answerBytes: number },
): Promise<Buffer | null> {
  signal.throwIfAborted();
  const answer = await new Promise<Buffer | null>((resolve, reject) => {
    const child = spawn(command, args, { env, cwd: "/", stdio: [pdf.fd, "pipe", "ignore"] });
    // The one place for the answer, however many pieces it comes in. Gone once the answer cannot be of use any more.
    let said: Buffer | null = Buffer.allocUnsafe(limits.answerBytes), length = 0;
    const end = () => {
      said = null;
      child.kill("SIGKILL");
    };
    const timer = setTimeout(end, limits.wallMs);
    signal.addEventListener("abort", end, { once: true });
    const settle = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", end);
    };
    child.stdout!.on("data", (chunk: Buffer) => {
      // What still comes is read and dropped until the process is gone.
      if (!said) return;
      if (length + chunk.length > limits.answerBytes) return end();
      length += chunk.copy(said, length);
    });
    child.once("error", (error) => {
      settle();
      reject(error);
    });
    child.once("close", (code, killed) => {
      settle();
      if (code === 0) resolve(said && Buffer.from(said.subarray(0, length)));
      else if (code === PDF_REFUSED || killed) resolve(null);
      else reject(new Error(`The process that reads the PDF did not start (${code})`));
    });
  });
  signal.throwIfAborted();
  return answer;
}
