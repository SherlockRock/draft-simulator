import { describe, expect, it } from "vitest";
import { appendIfAbsent } from "./canvasDeltas";

// A note copy: the route's canvasUpdate snapshot can land before its response.
describe("appendIfAbsent (note create / copy responses)", () => {
    it("the snapshot landed first: the response does not add a second copy", () => {
        const afterSnapshot = [{ id: "n1" }, { id: "n1-copy" }];
        expect(appendIfAbsent(afterSnapshot, { id: "n1-copy" })).toEqual(afterSnapshot);
    });

    it("the response landed first: it adds the row once", () => {
        expect(appendIfAbsent([{ id: "n1" }], { id: "n1-copy" })).toEqual([
            { id: "n1" },
            { id: "n1-copy" }
        ]);
    });
});
