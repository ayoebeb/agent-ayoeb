import { apiErrorMessage } from "./api-client";

// Keep the original UI message when wrapping an API error.
// Missing data with no API error is still an unexpected client failure.
export function apiErrorException(error: unknown, fallback?: string): Error {
	const exception = new Error(apiErrorMessage(error, fallback), { cause: error });
	Error.captureStackTrace?.(exception, apiErrorException);
	return exception;
}
