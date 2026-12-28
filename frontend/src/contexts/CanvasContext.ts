import { createContext, useContext, Setter, Resource, Accessor, JSX } from "solid-js";
import type { CanvasResponse, CanvasListItem, Viewport } from "@draft-sim/shared-types";
import type { CardLayout } from "../utils/canvasCardLayout";
import type { CanvasDeltaSink } from "../utils/canvasResponseVersions";

// Canvas context type definition - shared between CanvasWorkflow and consumers
type CanvasContextType = {
    canvas: Resource<CanvasResponse | undefined>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mutateCanvas: Setter<any>;
    // The resource's own refetch signature, not `() => void`: the pool-op
    // failure recovery needs the fresh payload back so it can reconcile ONLY
    // the pools slice. Callers that ignore the return are unaffected.
    refetchCanvas: () =>
        | CanvasResponse
        | Promise<CanvasResponse | undefined>
        | undefined
        | null;
    canvasList: Resource<CanvasListItem[] | undefined>;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mutateCanvasList: Setter<any>;
    cardLayout: Accessor<CardLayout>;
    setCardLayout: (layout: CardLayout) => void;
    createDraftCallback: Accessor<(() => void) | null>;
    setCreateDraftCallback: Setter<(() => void) | null>;
    navigateToDraftCallback: Accessor<
        ((positionX: number, positionY: number) => void) | null
    >;
    setNavigateToDraftCallback: Setter<
        ((positionX: number, positionY: number) => void) | null
    >;
    // Jump-to-viewport (presence slice 4): Canvas.tsx registers its animated
    // viewport setter on mount; null while no canvas view is live (e.g. the
    // draft view), which hides the Share popover's jump buttons.
    jumpToViewportCallback: Accessor<((viewport: Viewport) => void) | null>;
    setJumpToViewportCallback: Setter<((viewport: Viewport) => void) | null>;
    importCallback: Accessor<(() => void) | null>;
    setImportCallback: Setter<(() => void) | null>;
    createGroupCallback: Accessor<
        ((positionX: number, positionY: number) => void) | null
    >;
    setCreateGroupCallback: Setter<
        ((positionX: number, positionY: number) => void) | null
    >;
    refetchCanvasList: () => void;
    setEditingGroupIdCallback: Accessor<((id: string | null) => void) | null>;
    setSetEditingGroupIdCallback: Setter<((id: string | null) => void) | null>;
    deleteGroupCallback: Accessor<((groupId: string) => void) | null>;
    setDeleteGroupCallback: Setter<((groupId: string) => void) | null>;
    setEditingDraftIdCallback: Accessor<((id: string | null) => void) | null>;
    setSetEditingDraftIdCallback: Setter<((id: string | null) => void) | null>;
    // The mounted canvas view registers its version gate here, so the
    // workflow's own versioned REST responses (a rename) apply in version
    // order with the broadcasts (utils/canvasResponseVersions). null while no
    // canvas view is live.
    setCanvasDeltaSink: (sink: CanvasDeltaSink | null) => void;
    // Settings/share controls (managed by workflow, used by canvas sidebar)
    openSettings: () => void;
    // The unified Share popover has two entry points anchoring the same
    // content: the sidebar Share button and the top-right presence stack.
    shareAnchor: Accessor<ShareAnchor | null>;
    openShare: (anchor: ShareAnchor) => void;
    closeSharePopper: () => void;
    sharePopperContent: Accessor<JSX.Element | null>;
};

export type ShareAnchor = "sidebar" | "stack";

export const CanvasContext = createContext<CanvasContextType>();

export const useCanvasContext = () => {
    const context = useContext(CanvasContext);
    if (!context) {
        throw new Error("useCanvasContext must be used within CanvasWorkflow");
    }
    return context;
};
