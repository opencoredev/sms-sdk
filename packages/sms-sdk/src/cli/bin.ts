#!/usr/bin/env node
import { runCli } from "./index.js";

function writeWithBackpressure(chunk: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let writeDone = false;
    let needDrain = false;
    let drained = false;
    let checkingBackpressure = true;

    const finish = (error?: Error | null): void => {
      if (settled) {
        return;
      }
      if (error) {
        settled = true;
        cleanup();
        reject(error);
        return;
      }
      if (writeDone && (!needDrain || drained)) {
        settled = true;
        cleanup();
        resolve();
      }
    };
    const onError = (error: Error): void => {
      finish(error);
    };
    const onDrain = (): void => {
      drained = true;
      finish();
    };
    const cleanup = (): void => {
      process.stdout.off("error", onError);
      process.stdout.off("drain", onDrain);
    };

    process.stdout.once("error", onError);
    const ok = process.stdout.write(chunk, (error) => {
      writeDone = true;
      if (error) {
        finish(error);
      } else if (!checkingBackpressure) {
        finish();
      }
    });
    checkingBackpressure = false;
    if (!ok) {
      needDrain = true;
      process.stdout.once("drain", onDrain);
    }
    finish();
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
