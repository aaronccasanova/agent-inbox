import { getExitCode } from "./get-exit-code.mjs";

export async function writeResults(results, format, output = process.stdout) {
  const iterator = results[Symbol.asyncIterator]();
  let outputFailed = output.destroyed || output.writableEnded;
  let finishWrite;
  let exitCode = 0;

  const failOutput = () => {
    outputFailed = true;
    finishWrite?.(false);
  };

  output.on("error", failOutput);
  output.on("close", failOutput);

  try {
    while (!outputFailed) {
      const iteration = await iterator.next();

      if (iteration.done) return outputFailed ? 4 : exitCode;
      if (outputFailed) break;

      const written = await new Promise((resolve) => {
        finishWrite = resolve;

        try {
          output.write(renderResult(iteration.value, format), (error) => {
            if (error) outputFailed = true;
            resolve(!error && !outputFailed);
          });
        } catch {
          failOutput();
        }
      });

      finishWrite = undefined;

      if (!written) break;

      exitCode = getExitCode(iteration.value);
    }

    return 4;
  } finally {
    await iterator.return?.();
    output.removeListener("error", failOutput);
    output.removeListener("close", failOutput);
  }
}

export function renderResult(result, format) {
  if (format === "text") {
    return `${result.operation}: ${result.ok ? "ok" : result.error.code}\n${JSON.stringify(result.ok ? result.data : result.error, null, 2)}\n`;
  }

  return `${JSON.stringify(result)}\n`;
}
