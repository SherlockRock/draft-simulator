import {
    createContext,
    useContext,
    createSignal,
    createEffect,
    onCleanup,
    JSX,
    createMemo
} from "solid-js";
import { Socket } from "socket.io-client";
import {
    ConnectionStatus,
    ConnectionInfo,
    SocketContextValue,
    createAuthenticatedSocket,
    createAnonymousSocket
} from "./socketUtils";
import { useUser } from "../userProvider";
import ConnectionBanner from "../ConnectionBanner";

const VersusSocketContext = createContext<SocketContextValue>();

export function VersusSocketProvider(props: { children: JSX.Element }) {
    const accessor = useUser();
    const [user] = accessor();

    const [socket, setSocket] = createSignal<Socket | undefined>(undefined);
    const [connectionStatus, setConnectionStatus] =
        createSignal<ConnectionStatus>("connecting");
    const [reconnectAttempts, setReconnectAttempts] = createSignal(0);
    const [justReconnected, setJustReconnected] = createSignal(false);

    const clearReconnected = () => setJustReconnected(false);

    const reconnect = () => {
        const sock = socket();
        if (sock) {
            setReconnectAttempts(0);
            setConnectionStatus("connecting");
            sock.connect();
        }
    };

    const connectionInfo = createMemo<ConnectionInfo>(() => ({
        status: connectionStatus(),
        reconnectAttempts: reconnectAttempts()
    }));

    createEffect(() => {
        // Create authenticated socket if user is logged in, anonymous otherwise
        const currentUser = user();
        const newSocket = currentUser
            ? createAuthenticatedSocket()
            : createAnonymousSocket();

        // Track if we've had a successful connection before
        // so we can distinguish reconnects from initial connect
        let hasConnectedBefore = false;

        newSocket.on("connect", () => {
            setConnectionStatus("connected");
            setReconnectAttempts(0);
            // Set justReconnected if this is a reconnect (not initial connection)
            if (hasConnectedBefore) {
                setJustReconnected(true);
            }
            hasConnectedBefore = true;
        });

        newSocket.on("disconnect", () => {
            setConnectionStatus("disconnected");
        });

        // The namespace refused us (auth rejected) after the transport came
        // up. The Manager will not retry on its own here, so the status must
        // leave "connecting" or the banner stays stuck.
        newSocket.on("connect_error", () => {
            if (!newSocket.active) setConnectionStatus("error");
        });

        // Only namespace connect marks us connected and requests a resync.
        // The Manager's "reconnect" fires earlier, while socket.connected is
        // still false: reporting "connected" then made the workflow's listener
        // effect run too early and skip registration, and the namespace
        // connect that followed set the same status, so the effect never ran
        // again and the listeners were never re-attached (CanvasSocketProvider
        // dropped the same handler for the same reason).

        newSocket.io.on("reconnect_attempt", (attemptNumber) => {
            setConnectionStatus("connecting");
            setReconnectAttempts(attemptNumber);
        });

        newSocket.io.on("reconnect_failed", () => {
            setConnectionStatus("error");
        });

        setSocket(newSocket);

        onCleanup(() => {
            newSocket.disconnect();
            newSocket.off("connect");
            newSocket.off("disconnect");
            newSocket.off("connect_error");
            newSocket.io.off("reconnect_attempt");
            newSocket.io.off("reconnect_failed");
        });
    });

    const contextValue: SocketContextValue = {
        socket,
        connectionStatus,
        connectionInfo,
        reconnect,
        justReconnected,
        clearReconnected
    };

    return (
        <VersusSocketContext.Provider value={contextValue}>
            <div class="flex flex-1 flex-col overflow-hidden">
                <ConnectionBanner
                    connectionStatus={connectionStatus}
                    connectionInfo={connectionInfo}
                    onReconnect={reconnect}
                />
                {props.children}
            </div>
        </VersusSocketContext.Provider>
    );
}

export function useVersusSocket(): SocketContextValue {
    const context = useContext(VersusSocketContext);
    if (!context) {
        throw new Error("useVersusSocket must be used within VersusSocketProvider");
    }
    return context;
}
