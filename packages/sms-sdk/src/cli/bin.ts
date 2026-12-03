#!/usr/bin/env node
import { runCli } from "./index.js";

function writeWithBackpressure(chunk: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error): void => {
      cleanup();
      reject(error);
    };
    const onDrain = (): void => {
      cleanup();
      resolve();
    };
    const cleanup = (): void => {
      process.stdout.off("error", onError);
      process.stdout.off("drain", onDrain);
    };
    process.stdout.once("error", onError);
    if (process.stdout.write(chunk)) {
      cleanup();
      resolve();
    } else {
      process.stdout.once("drain", onDrain);
    }
  });
}

const exitCode = await runCli({
  argv: process.argv.slice(2),
  env: process.env,
  stdin: process.stdin,
  io: {
    stdout: (line) => process.stdout.write(`${line}\n`),
    stderr: (line) => process.stderr.write(`${line}\n`),
    writeRaw: writeWithBackpressure,
  },
});
process.exitCode = exitCode;
