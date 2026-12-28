import {
    createContext,
    useContext,
    createSignal,
    createEffect,
    onCleanup,
    JSX,
    createMemo,
    Show
} from "solid-js";
import { Socket } from "socket.io-client";
import {
    ConnectionStatus,
    ConnectionInfo,
    SocketContextValue,
    createAuthenticatedSocket
} from "./socketUtils";
import { useUser } from "../userProvider";
import ConnectionBanner from "../ConnectionBanner";

const NavigatorSocketContext = createContext<SocketContextValue>();

export function NavigatorSocketProvider(props: { children: JSX.Element }) {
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
        const currentUser = user();
        if (!currentUser) {
            setSocket(undefined);
            setConnectionStatus("disconnected");
            setReconnectAttempts(0);
            setJustReconnected(false);
            return;
        }

        const newSocket = createAuthenticatedSocket();
        let hasConnectedBefore = false;

        newSocket.on("connect", () => {
            setConnectionStatus("connected");
            setReconnectAttempts(0);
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
        <NavigatorSocketContext.Provider value={contextValue}>
            <div class="flex flex-1 flex-col overflow-hidden">
                <Show when={user()}>
                    <ConnectionBanner
                        connectionStatus={connectionStatus}
                        connectionInfo={connectionInfo}
                        onReconnect={reconnect}
                    />
                </Show>
                {props.children}
            </div>
        </NavigatorSocketContext.Provider>
    );
}

export function useNavigatorSocket(): SocketContextValue {
    const context = useContext(NavigatorSocketContext);
    if (!context) {
        throw new Error("useNavigatorSocket must be used within NavigatorSocketProvider");
    }
    return context;
}
