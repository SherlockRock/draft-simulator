import { z } from "zod";
import toast from "solid-toast";

/**
 * Custom error class for API validation failures.
 * Thrown when a response doesn't match the expected schema.
 */
export class ValidationError extends Error {
    public zodError: z.ZodError;

    constructor(zodError: z.ZodError) {
        super("API response validation failed");
        this.name = "ValidationError";
        this.zodError = zodError;
    }
}

export class ApiError extends Error {
    public status: number;
    /** The server's `error` text, when the response carried one. */
    public serverMessage?: string;

    constructor(status: number, serverMessage?: string, message?: string) {
        super(message ?? `API error: ${status}`);
        this.name = "ApiError";
        this.status = status;
        this.serverMessage = serverMessage;
    }
}

/** The `error` string of a failed response's JSON body, if it has one. */
async function readServerMessage(res: Response): Promise<string | undefined> {
    try {
        const body: unknown = await res.json();
        const error = (body as { error?: unknown } | null)?.error;
        return typeof error === "string" ? error : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The ApiError for a non-2xx response. It carries the server's JSON `error` as
 * serverMessage whenever there is one. A 413 (body over the server's limit,
 * e.g. a large import) also uses that text as its message, such as
 * "Import too large (max 10 MB)", so callers that show error.message tell the
 * user why; other statuses keep "API error: <status>".
 */
export async function apiErrorFromResponse(res: Response): Promise<ApiError> {
    const serverMessage = await readServerMessage(res);
    if (res.status !== 413) return new ApiError(res.status, serverMessage);
    return new ApiError(413, serverMessage, serverMessage || "Request too large");
}

const BASE_URL =
    import.meta.env.VITE_ENVIRONMENT === "production"
        ? `${import.meta.env.VITE_API_URL}/api`
        : "/api";

// Deduplicates concurrent refresh attempts so multiple 401s
// don't fire multiple refresh requests.
let refreshPromise: Promise<boolean> | null = null;

// Tracks whether we've already detected auth expiry to avoid
// redundant refresh attempts on subsequent 401s.
let authIsExpired = false;

// Callback fired when a token refresh fails, signaling auth expiry.
let onAuthExpired: (() => void) | null = null;

export function setAuthExpiredHandler(handler: () => void) {
    onAuthExpired = handler;
}

export function resetAuthExpired() {
    authIsExpired = false;
}

export function markAuthExpired() {
    authIsExpired = true;
    onAuthExpired?.();
}

async function refreshAccessToken(): Promise<boolean> {
    try {
        const res = await fetch(`${BASE_URL}/auth/refresh-token`, {
            credentials: "include"
        });
        return res.ok;
    } catch {
        return false;
    }
}

/**
 * Fetch wrapper that retries once on 401 by refreshing the access token.
 */
export async function fetchWithRefresh(
    url: string,
    options: RequestInit
): Promise<Response> {
    const res = await fetch(url, options);
    if (res.status !== 401) return res;

    // Don't attempt refresh if we already know auth is expired
    if (authIsExpired) return res;

    if (!refreshPromise) {
        refreshPromise = refreshAccessToken().finally(() => {
            refreshPromise = null;
        });
    }

    const refreshed = await refreshPromise;
    if (!refreshed) {
        markAuthExpired();
        return res;
    }

    return fetch(url, options);
}

/**
 * Parse and validate API response data against a Zod schema.
 * Shows a toast and throws ValidationError on failure.
 */
function validateResponse<T>(data: unknown, schema: z.ZodType<T>): T {
    const result = schema.safeParse(data);
    if (!result.success) {
        toast.error("Something went wrong. Please try again.");
        console.error("API validation failed:", result.error.format());
        throw new ValidationError(result.error);
    }
    return result.data;
}

/**
 * Validated GET request.
 */
export async function apiGet<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const res = await fetchWithRefresh(`${BASE_URL}${path}`, {
        credentials: "include"
    });
    if (!res.ok) {
        throw await apiErrorFromResponse(res);
    }
    const data = await res.json();
    return validateResponse(data, schema);
}

/**
 * Validated POST request.
 */
export async function apiPost<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>
): Promise<T> {
    const res = await fetchWithRefresh(`${BASE_URL}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body)
    });
    if (!res.ok) {
        throw await apiErrorFromResponse(res);
    }
    const data = await res.json();
    return validateResponse(data, schema);
}

/**
 * Validated PUT request.
 */
export async function apiPut<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>
): Promise<T> {
    const res = await fetchWithRefresh(`${BASE_URL}${path}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body)
    });
    if (!res.ok) {
        throw await apiErrorFromResponse(res);
    }
    const data = await res.json();
    return validateResponse(data, schema);
}

/**
 * Validated DELETE request.
 */
export async function apiDelete<T>(
    path: string,
    schema: z.ZodType<T>,
    body?: unknown
): Promise<T> {
    const options: RequestInit = {
        method: "DELETE",
        credentials: "include"
    };
    if (body !== undefined) {
        options.headers = { "Content-Type": "application/json" };
        options.body = JSON.stringify(body);
    }
    const res = await fetchWithRefresh(`${BASE_URL}${path}`, options);
    if (!res.ok) {
        throw await apiErrorFromResponse(res);
    }
    const data = await res.json();
    return validateResponse(data, schema);
}

/**
 * Validated PATCH request.
 */
export async function apiPatch<T>(
    path: string,
    body: unknown,
    schema: z.ZodType<T>
): Promise<T> {
    const res = await fetchWithRefresh(`${BASE_URL}${path}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify(body)
    });
    if (!res.ok) {
        throw await apiErrorFromResponse(res);
    }
    const data = await res.json();
    return validateResponse(data, schema);
}
