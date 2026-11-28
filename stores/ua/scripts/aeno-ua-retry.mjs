const transientCodes = new Set(["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "ENOTFOUND", "UND_ERR_CONNECT_TIMEOUT"]);

function isTransientError(error) {
  return Boolean(error?.transient) || ["AbortError", "TimeoutError"].includes(error?.name) || transientCodes.has(error?.code);
}

function transientHttpError(status) {
  const error = new Error(`Transient upstream HTTP ${status}.`);
  error.transient = true;
  error.status = status;
  return error;
}

async function retryTransient(operation, { attempts = 3, baseDelayMs = 500, sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)) } = {}) {
  if (!Number.isInteger(attempts) || attempts < 1 || attempts > 5) throw new Error("Invalid retry attempt count.");
  let lastError;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      lastError = error;
      if (attempt === attempts || !isTransientError(error)) throw error;
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastError;
}

export { isTransientError, retryTransient, transientHttpError };
