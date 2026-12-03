#!/usr/bin/env node
import { createStdioLineWriter } from "../mcp/stdio.js";
import { runCli } from "./index.js";

let stdoutError: Error | undefined;
let cliFinished = false;
let reportedStdoutError = false;

function recordStdoutError(error: Error): void {
  stdoutError ??= error;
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

// Keep the stream-level listener active across the entire process lifetime
// because Node can emit stdout "error" events after write(chunk, cb) returns.
const writeWithBackpressure = createStdioLineWriter(process.stdout, {
  onError: recordStdoutError,
});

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
