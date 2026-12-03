#!/usr/bin/env node
import { runCli } from "./index.js";

let stdoutError: Error | undefined;
let activeWriteReject: ((error: Error) => void) | undefined;
let cliFinished = false;
let reportedStdoutError = false;

function recordStdoutError(error: Error): void {
  stdoutError ??= error;
  const reject = activeWriteReject;
  activeWriteReject = undefined;
  if (reject !== undefined) {
    reject(error);
  }
  if (!process.stdin.destroyed) {
    process.stdin.destroy();
  }
  if (!process.exitCode || process.exitCode === 0) {
    process.exitCode = 1;
  }
  if (cliFinished && !reportedStdoutError) {
    reportedStdoutError = true;
    process.stderr.write(`error: ${error.message}\n`);
  }
}

// Keep a stream-level listener active across the entire session because Node
// invokes write(chunk, cb) before emitting the stream's "error" event.
process.stdout.on("error", recordStdoutError);

function writeWithBackpressure(chunk: string): Promise<void> {
  if (stdoutError !== undefined) {
    return Promise.reject(stdoutError);
  }
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let writeDone = false;
    let needDrain = false;
    let drained = false;
    let checkingBackpressure = true;

    const cleanup = (): void => {
      process.stdout.off("drain", onDrain);
      if (activeWriteReject === onStreamError) {
        activeWriteReject = undefined;
      }
    };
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
    const onStreamError = (error: Error): void => {
      finish(error);
    };
    const onDrain = (): void => {
      drained = true;
      finish();
    };

    activeWriteReject = onStreamError;
    const ok = process.stdout.write(chunk, (error) => {
      writeDone = true;
      if (error) {
        recordStdoutError(error);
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

try {
  const exitCode = await runCli({
    argv: process.argv.slice(2),
    env: process.env,
    stdin: process.stdin,
    io: {
      stdout: (line) => {
        process.stdout.write(`${line}\n`, (error) => {
          if (error) {
            recordStdoutError(error);
          }
        });
      },
      stderr: (line) => {
        process.stderr.write(`${line}\n`);
      },
      writeRaw: writeWithBackpressure,
    },
  });
  cliFinished = true;
  if (stdoutError !== undefined) {
    if (exitCode === 0 && !reportedStdoutError) {
      reportedStdoutError = true;
      process.stderr.write(`error: ${stdoutError.message}\n`);
    }
    process.exitCode = exitCode === 0 ? 1 : exitCode;
  } else {
    process.exitCode = exitCode;
  }
} catch (error) {
  cliFinished = true;
  reportedStdoutError = true;
  process.stderr.write(`error: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
