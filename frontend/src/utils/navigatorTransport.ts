import { z } from "zod";

/** The one compression the navigator socket negotiates (backend
 *  services/navigatorTransport.js). The server deflates a large payload once
 *  per broadcast and sends it as a binary attachment on `<event>Z`. */
export const NAVIGATOR_COMPRESSION = "deflate-raw";

/** True when this browser can inflate `deflate-raw` natively. Without it the
 *  client joins without asking for compression and keeps getting plain JSON. */
export function supportsNavigatorCompression(): boolean {
    if (typeof DecompressionStream !== "function") return false;
    try {
        new DecompressionStream(NAVIGATOR_COMPRESSION);
        return true;
    } catch {
        return false;
    }
}

/** A compressed payload as socket.io-client hands it over: an ArrayBuffer in
 *  the browser, a Uint8Array (Buffer) under Node. */
export const CompressedPayloadSchema = z.union([
    z.instanceof(ArrayBuffer),
    z.instanceof(Uint8Array)
]);
export type CompressedPayload = z.infer<typeof CompressedPayloadSchema>;

/** Inflates a `deflate-raw` payload to its UTF-8 text. */
export async function inflateToText(payload: CompressedPayload): Promise<string> {
    const stream = new DecompressionStream(NAVIGATOR_COMPRESSION);
    const writer = stream.writable.getWriter();
    // A corrupt payload rejects these too; `text()` below reports it.
    void writer.write(new Uint8Array(payload)).catch(() => undefined);
    void writer.close().catch(() => undefined);
    return new Response(stream.readable).text();
}

/** Delivers socket messages in arrival order even though a compressed one
 *  needs an async inflate first. While nothing is waiting a plain message is
 *  delivered synchronously, exactly as without compression; once a compressed
 *  message is pending, later messages queue behind it. Inflates run as soon as
 *  they arrive; only delivery is ordered. */
export interface OrderedInbox {
    deliver(step: () => void): void;
    deliverAfter<T>(pending: Promise<T>, step: (value: T) => void): void;
}

export function createOrderedInbox(onError: (error: Error) => void): OrderedInbox {
    let tail: Promise<void> | null = null;
    let queued = 0;

    const guarded = (step: () => void) => {
        try {
            step();
        } catch (error) {
            onError(error instanceof Error ? error : new Error(String(error)));
        }
    };
    const enqueue = (run: () => Promise<void>) => {
        queued += 1;
        const prior = tail ?? Promise.resolve();
        tail = prior.then(run).finally(() => {
            queued -= 1;
            if (queued === 0) tail = null;
        });
    };

    return {
        deliver(step) {
            if (tail === null) {
                guarded(step);
                return;
            }
            enqueue(async () => guarded(step));
        },
        deliverAfter(pending, step) {
            // Start waiting now (the inflate is already running), deliver in order.
            const settled = pending.then(
                (value) => () => step(value),
                (error) => () =>
                    onError(error instanceof Error ? error : new Error(String(error)))
            );
            enqueue(async () => guarded(await settled));
        }
    };
}
