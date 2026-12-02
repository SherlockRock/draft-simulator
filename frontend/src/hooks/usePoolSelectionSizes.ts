import { createStore, produce } from "solid-js/store";

/** Pool cards wrap with their contents; measure untransformed world dimensions. */
export const usePoolSelectionSizes = () => {
    const [sizes, setSizes] = createStore<
        Record<string, { width: number; height: number }>
    >({});
    return {
        sizeOf: (id: string) => sizes[id] ?? null,
        observe: (id: string, element: HTMLDivElement) => {
            const measure = () =>
                setSizes(id, {
                    width: element.offsetWidth,
                    height: element.offsetHeight
                });
            measure();
            const observer = new ResizeObserver(measure);
            observer.observe(element);
            return () => {
                observer.disconnect();
                setSizes(
                    produce((draft) => {
                        delete draft[id];
                    })
                );
            };
        }
    };
};
