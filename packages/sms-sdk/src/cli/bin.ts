#!/usr/bin/env node
import { runCli } from "./index.js";

const exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  stdin: process.stdin,
  io: {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    writeRaw: (chunk) => process.stdout.write(chunk),
  },
});
process.exitCode = exitCode;
