import childProcess from "node:child_process";
import dgram from "node:dgram";
import dns from "node:dns";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";
import workers from "node:worker_threads";

/*
 * Loaded before a program (`--import`). At its end it writes to the file named by SAID what the program asked Node for beyond its own
 * code: files by path, connections, names, processes and workers. What native code does itself, such as looking for the
 * system's fonts, is not seen here.
 */

const said = [], write = fs.writeFileSync, end = process.env.SAID;
/** Its own code and packages, which Node reads through the same functions. */
const own = (path) => /[\\/](node_modules|server[\\/](src|dist))[\\/]/.test(path) || /[\\/]package\.json$/.test(path);
const watch = (object, name, about) => {
  const real = object[name];
  if (typeof real !== "function") return;
  object[name] = function (...args) {
    const what = about(...args);
    if (what !== null) said.push(`${name} ${what}`);
    return new.target ? Reflect.construct(real, args) : Reflect.apply(real, this, args);
  };
};
const path = (first) => typeof first === "string" || first instanceof URL ? own(String(first)) ? null : String(first) : null;
for (const files of [fs, fs.promises]) for (const name of ["open", "openSync", "readFile", "readFileSync", "readdir", "readdirSync", "opendir", "createReadStream", "createWriteStream", "writeFile", "writeFileSync", "appendFile", "appendFileSync"]) watch(files, name, path);
// Everything is read from standard input.
watch(fs, "readSync", (from) => from === 0 ? null : "from another file");
watch(net.Socket.prototype, "connect", (...args) => JSON.stringify(args[0]));
watch(dgram, "createSocket", () => "");
for (const name of ["lookup", "resolve"]) for (const names of [dns, dns.promises]) watch(names, name, String);
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) watch(childProcess, name, String);
watch(workers, "Worker", String);
watch(globalThis, "fetch", String);
syncBuiltinESMExports();
process.on("exit", () => { write(end, JSON.stringify(said)); });
